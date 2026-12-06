// The order runner applies the checks in src/buyer/checks.ts to every answer before it relies on it.
// A proxy sits in front of one service and changes one answer; the runner stops with the check's
// code and subject, and the stage after it never runs.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { consideredQuotesRoot, invoiceFields } from '@euthyna/shared';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { CheckFailure, releaseContext } from '../src/buyer/checks.ts';
import { MAX_SECONDS } from '../src/clock.ts';
import { BuyerError, runOrder, StoredBodyUnusable, type BuyerDeps } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { digestOf, parseSigned, signDigest, signedToWire, signRecord, WireError, type Signed } from '../src/records/wire.ts';
import type { RecordDomain, RecordMessage, RecordName } from '@euthyna/shared';
import { openStore, StoredRecordError } from '../src/store.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

type Seen = { method: string; url: string };
type Rewrite = (seen: Seen, answer: { status: number; text: string }) => string | { status: number; text: string } | undefined;

/** Signs as a misbehaving issuer would: over the digest directly, past the time bound signRecord enforces. */
function signUnbounded<N extends RecordName>(domain: RecordDomain, name: N, message: RecordMessage<N>, key: Hex): Signed<N> {
  return { message, signature: signDigest(key, digestOf(domain, name, message)) };
}

/** Forwards every request to `target`; `rewrite` may replace an answer's body, or its status and body. Records each request. */
function proxy(target: string, rewrite: Rewrite): Promise<{ url: string; server: Server; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const init: RequestInit = { method: req.method! };
    if (req.method === 'POST') Object.assign(init, { body, headers: { 'content-type': 'application/json' } });
    const upstream = await fetch(`${target}${req.url}`, init);
    const answer = { status: upstream.status, text: await upstream.text() };
    const s = { method: req.method!, url: req.url! };
    seen.push(s);
    const changed = rewrite(s, answer);
    const out = typeof changed === 'string' ? { status: answer.status, text: changed } : (changed ?? answer);
    res.writeHead(out.status, { 'content-type': 'application/json' }).end(out.text);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, seen })));
}

function depsFor(urls: Partial<{ vault: string; alpha: string; beta: string }> = {}): BuyerDeps {
  const store = openStore(':memory:');
  migrateBuyerStore(store);
  return {
    domain: w.domain,
    clock: w.clock,
    pinned: w.pinned,
    buyerKey: w.keys.buyer,
    vaultUrl: urls.vault ?? w.urls.vault,
    providerUrls: { alpha: urls.alpha ?? w.urls.alpha, beta: urls.beta ?? w.urls.beta },
    store,
  };
}

const policy = (fee: string, requiredFields: readonly string[]) => ({ fee, requiredFields, quoteTtlSeconds: 600 });
const quoteRows = () =>
  (['alpha', 'beta'] as const).reduce((n, p) => n + Number((w.providerDb[p].prepare('SELECT COUNT(*) AS n FROM quotes').get() as { n: number }).n), 0);
const storedReleases = (d: BuyerDeps) => Number((d.store.prepare('SELECT COUNT(*) AS n FROM releases').get() as { n: number }).n);
const posts = (seen: Seen[], path: RegExp) => seen.filter((s) => s.method === 'POST' && path.test(s.url)).length;

async function refused(run: Promise<unknown>, code: string, subject: string): Promise<void> {
  await assert.rejects(run, (err: unknown) => {
    assert.ok(err instanceof CheckFailure, `not a check failure: ${String(err)}`);
    assert.equal(err.code, code);
    assert.equal(err.subject, subject);
    return true;
  });
}

/** Re-signs the quote in a provider's /quote answer with that provider's own key after `change`. */
function resignQuote(name: 'alpha' | 'beta', change: (m: ReturnType<typeof parseSigned<'QuoteEnvelope'>>['message']) => object): Rewrite {
  return (s, a) => {
    if (s.method !== 'POST' || s.url !== '/quote' || a.status !== 200) return undefined;
    const body = JSON.parse(a.text) as { quote: unknown; opening: unknown };
    const q = parseSigned('QuoteEnvelope', body.quote);
    const message = { ...q.message, ...change(q.message) } as typeof q.message;
    return JSON.stringify({ ...body, quote: signedToWire('QuoteEnvelope', signRecord(w.domain, 'QuoteEnvelope', message, w.keys[name])) });
  };
}

test('a mandate whose allowed-field list does not open its commitment: OPENING_MISMATCH, no quote asked, nothing stored', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields]));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const p = await proxy(w.urls.vault, (s, a) => {
    if (s.method !== 'GET' || !s.url.endsWith('/mandate')) return undefined;
    return JSON.stringify({ ...(JSON.parse(a.text) as object), allowedFields: [...invoiceFields] });
  });
  try {
    const { orderId } = w.newOrder();
    const d = depsFor({ vault: p.url });
    const before = { snap: w.snapshot(), quotes: quoteRows() };
    await refused(runOrder(d, orderId as Hex), 'OPENING_MISMATCH', 'mandate.allowedFieldsCommit');
    assert.equal(quoteRows(), before.quotes, 'a quote was asked for');
    assert.deepEqual(w.snapshot(), before.snap);
    assert.equal(storedReleases(d), 0);
  } finally {
    p.server.close();
  }
});

test('a quote whose field count differs from its opening: OPENING_MISMATCH, no release sent, nothing stored', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const pa = await proxy(w.urls.alpha, resignQuote('alpha', (m) => ({ requiredFieldCount: m.requiredFieldCount + 1 })));
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    const { orderId } = w.newOrder();
    const d = depsFor({ alpha: pa.url, vault: pv.url });
    const before = w.counts();
    await refused(runOrder(d, orderId as Hex), 'OPENING_MISMATCH', 'alpha.requiredFieldCount');
    assert.equal(posts(pv.seen, /^\/release$/), 0);
    assert.deepEqual(w.counts(), before);
    assert.equal(storedReleases(d), 0);
  } finally {
    pa.server.close();
    pv.server.close();
  }
});

test('the lowest quote pays an address other than its pinned payout: it is not chosen, beta wins', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const elsewhere = privateKeyToAddress(generatePrivateKey());
  const pa = await proxy(w.urls.alpha, resignQuote('alpha', () => ({ payoutRecipient: elsewhere })));
  try {
    const { orderId } = w.newOrder();
    const out = await runOrder(depsFor({ alpha: pa.url }), orderId as Hex);
    assert.equal(out.outcome, 'SETTLEABLE');
    if (out.outcome !== 'SETTLEABLE') return;
    assert.equal(out.winner, 'beta');
    assert.equal(out.bundle.records.acceptance.message.payoutRecipient, w.pinned.providers.beta.payout);
    assert.match(out.bundle.decisionRationale, /alpha: rejected, payout address is not the pinned one/);
  } finally {
    pa.server.close();
  }
});

test('the lowest quote has expired: it is not chosen, beta wins', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const pa = await proxy(w.urls.alpha, resignQuote('alpha', (m) => ({ quoteExpiry: m.quotedAt - 1n })));
  try {
    const { orderId } = w.newOrder();
    const out = await runOrder(depsFor({ alpha: pa.url }), orderId as Hex);
    assert.equal(out.outcome, 'SETTLEABLE');
    if (out.outcome !== 'SETTLEABLE') return;
    assert.equal(out.winner, 'beta');
    assert.match(out.bundle.decisionRationale, /alpha: rejected, quote expired/);
  } finally {
    pa.server.close();
  }
});

/** Runs one order to completion with alpha winning, and returns the vault's release answer and alpha's verify answer. */
async function answersOfAnotherOrder(): Promise<{ release: string; verify: string }> {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const kept = { release: '', verify: '' };
  const pv = await proxy(w.urls.vault, (s, a) => void (s.url === '/release' && (kept.release = a.text)));
  const pa = await proxy(w.urls.alpha, (s, a) => void (s.url === '/verify' && (kept.verify = a.text)));
  try {
    const { orderId } = w.newOrder();
    const out = await runOrder(depsFor({ vault: pv.url, alpha: pa.url }), orderId as Hex);
    assert.equal(out.outcome, 'SETTLEABLE');
  } finally {
    pv.server.close();
    pa.server.close();
  }
  assert.ok(kept.release !== '' && kept.verify !== '');
  return kept;
}

test('a release answer signed for another order: LINK_MISMATCH on the acknowledgement, no verify, no result forwarded', async () => {
  const other = await answersOfAnotherOrder();
  const pv = await proxy(w.urls.vault, (s) => (s.method === 'POST' && s.url === '/release' ? other.release : undefined));
  const pa = await proxy(w.urls.alpha, () => undefined);
  try {
    const { orderId } = w.newOrder();
    await refused(runOrder(depsFor({ vault: pv.url, alpha: pa.url }), orderId as Hex), 'LINK_MISMATCH', 'deliveryAck.orderId');
    assert.equal(posts(pa.seen, /^\/verify$/), 0, 'verify was called');
    assert.equal(posts(pv.seen, /\/result$/), 0, 'a result was forwarded');
  } finally {
    pv.server.close();
    pa.server.close();
  }
});

test('a verify answer signed for another order: LINK_MISMATCH on the result, no result forwarded', async () => {
  const other = await answersOfAnotherOrder();
  const pa = await proxy(w.urls.alpha, (s) => (s.method === 'POST' && s.url === '/verify' ? other.verify : undefined));
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    const { orderId } = w.newOrder();
    await refused(runOrder(depsFor({ vault: pv.url, alpha: pa.url }), orderId as Hex), 'LINK_MISMATCH', 'result.orderId');
    assert.equal(posts(pv.seen, /\/result$/), 0, 'a result was forwarded');
  } finally {
    pv.server.close();
    pa.server.close();
  }
});

test('a result invoicing a fee other than the agreed one: FEE_MISMATCH, no result forwarded', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const pa = await proxy(w.urls.alpha, (s, a) => {
    if (s.method !== 'POST' || s.url !== '/verify' || a.status !== 200) return undefined;
    const body = JSON.parse(a.text) as { result: unknown; opening: unknown };
    const r = parseSigned('VerificationResult', body.result);
    const message = { ...r.message, invoicedFee: r.message.invoicedFee + 1n };
    return JSON.stringify({ ...body, result: signedToWire('VerificationResult', signRecord(w.domain, 'VerificationResult', message, w.keys.alpha)) });
  });
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    const { orderId } = w.newOrder();
    await refused(runOrder(depsFor({ vault: pv.url, alpha: pa.url }), orderId as Hex), 'FEE_MISMATCH', 'result.invoicedFee');
    assert.equal(posts(pv.seen, /\/result$/), 0, 'a result was forwarded');
  } finally {
    pv.server.close();
    pa.server.close();
  }
});

test('a result completed after the mandate expires, which SettlementVault can never settle: MANDATE_EXPIRED, no result forwarded and no SETTLEABLE outcome', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  let resigned = false;
  const pa = await proxy(w.urls.alpha, (s, a) => {
    if (s.method !== 'POST' || s.url !== '/verify' || a.status !== 200) return undefined;
    const body = JSON.parse(a.text) as { result: unknown; opening: unknown };
    const r = parseSigned('VerificationResult', body.result);
    const message = { ...r.message, completedAt: 1n << 62n };
    resigned = true;
    return JSON.stringify({ ...body, result: signedToWire('VerificationResult', signRecord(w.domain, 'VerificationResult', message, w.keys.alpha)) });
  });
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    const { orderId } = w.newOrder();
    await refused(runOrder(depsFor({ vault: pv.url, alpha: pa.url }), orderId as Hex), 'MANDATE_EXPIRED', 'result.completedAt <= expiry');
    assert.ok(resigned, 'the result was never re-signed');
    assert.equal(posts(pv.seen, /\/result$/), 0, 'a result was forwarded');
  } finally {
    pv.server.close();
    pa.server.close();
  }
});

/** A run whose release answer is cut short after the vault reserved: the body and context stay stored. Returns the order and the store. */
async function storedThenStopped(): Promise<{ orderId: Hex; d: BuyerDeps }> {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const pv = await proxy(w.urls.vault, (s) => (s.method === 'POST' && s.url === '/release' ? '{}' : undefined));
  const { orderId } = w.newOrder();
  const d = depsFor({ vault: pv.url });
  try {
    await refused(runOrder(d, orderId as Hex), 'MALFORMED', 'releaseReceipt');
  } finally {
    pv.server.close();
  }
  assert.equal(storedReleases(d), 1);
  return { orderId: orderId as Hex, d };
}

test('a restart whose stored quote opening does not match the stored quote: OPENING_MISMATCH, the stored body is not sent', async () => {
  const { orderId, d } = await storedThenStopped();
  const row = d.store.prepare('SELECT context FROM release_context WHERE order_id = ?').get(orderId.toLowerCase()) as { context: string };
  const context = JSON.parse(row.context) as { openings: { alpha: { requiredFields: string[] } } };
  context.openings.alpha.requiredFields = context.openings.alpha.requiredFields.slice(1);
  d.store.prepare('UPDATE release_context SET context = ? WHERE order_id = ?').run(JSON.stringify(context), orderId.toLowerCase());
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    await refused(runOrder({ ...d, vaultUrl: pv.url }, orderId), 'OPENING_MISMATCH', 'alpha.requiredFieldsCommit');
    assert.equal(posts(pv.seen, /^\/release$/), 0, 'the stored body was sent');
  } finally {
    pv.server.close();
  }
});

test('a restart whose stored acceptance is signed by another key: UNTRUSTED_AUTHORITY, the stored body is not sent', async () => {
  const { orderId, d } = await storedThenStopped();
  const row = d.store.prepare('SELECT body FROM releases WHERE order_id = ?').get(orderId.toLowerCase()) as { body: string };
  const body = JSON.parse(row.body) as { acceptance: unknown };
  const acceptance = parseSigned('OrderAcceptance', body.acceptance);
  body.acceptance = signedToWire('OrderAcceptance', signRecord(w.domain, 'OrderAcceptance', acceptance.message, generatePrivateKey()));
  d.store.prepare('UPDATE releases SET body = ? WHERE order_id = ?').run(JSON.stringify(body), orderId.toLowerCase());
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    await refused(runOrder({ ...d, vaultUrl: pv.url }, orderId), 'UNTRUSTED_AUTHORITY', 'acceptance');
    assert.equal(posts(pv.seen, /^\/release$/), 0, 'the stored body was sent');
  } finally {
    pv.server.close();
  }
});

test('a refused release is reported by its status and code only, with nothing else from the answer', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId } = w.newOrder();
  const first = await runOrder(depsFor(), orderId as Hex);
  assert.equal(first.outcome, 'SETTLEABLE');
  // A second runner with its own store signs a new acceptance for the same order; the vault refuses it.
  await assert.rejects(runOrder(depsFor(), orderId as Hex), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /^release: HTTP 409 [A-Z_]+$/);
    return true;
  });
});

test('an answer that is not JSON is refused without quoting it', async () => {
  const marker = 'not-json-answer-marker';
  const p = await proxy(w.urls.vault, (s) => (s.method === 'GET' && s.url.endsWith('/mandate') ? marker : undefined));
  try {
    const { orderId } = w.newOrder();
    await assert.rejects(runOrder(depsFor({ vault: p.url }), orderId as Hex), (err: unknown) => {
      assert.ok(err instanceof CheckFailure, `not a check failure: ${String(err)}`);
      assert.equal(err.code, 'MALFORMED');
      assert.equal(err.subject, 'mandate view');
      assert.ok(!err.message.includes(marker), 'the answer was quoted');
      return true;
    });
  } finally {
    p.server.close();
  }
});

test('no compliant quote: NO_ELIGIBLE_PROVIDER, nothing stored in the buyer store, no release sent', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields]));
  setQuotePolicy(w.providerDb.beta, policy('6500000', ALLOWED));
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    const { orderId } = w.newOrder();
    const d = depsFor({ vault: pv.url });
    const out = await runOrder(d, orderId as Hex);
    assert.equal(out.outcome, 'NO_ELIGIBLE_PROVIDER');
    assert.equal(storedReleases(d), 0);
    assert.equal(posts(pv.seen, /^\/release$/), 0);
  } finally {
    pv.server.close();
  }
});

test('the outcome holds no key of any party, bare or 0x-prefixed', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId } = w.newOrder();
  const out = await runOrder(depsFor(), orderId as Hex);
  // The full outcome, with its audit bundle, is the one scanned; a refusal outcome would pass vacuously.
  assert.equal(out.outcome, 'SETTLEABLE');
  const text = JSON.stringify(out).toLowerCase();
  const parties = Object.entries(w.keys);
  assert.deepEqual(parties.map(([p]) => p).sort(), ['alpha', 'bank', 'beta', 'buyer', 'release']);
  for (const [party, key] of parties) {
    assert.ok(!text.includes(key.slice(2).toLowerCase()), `the ${party} key is in the outcome`);
  }
});

test('a mandate answer with a non-200 status is refused by its status even when its body is a valid mandate; no quote asked', async () => {
  const p = await proxy(w.urls.vault, (s, a) => (s.method === 'GET' && s.url.endsWith('/mandate') ? { status: 503, text: a.text } : undefined));
  try {
    const { orderId } = w.newOrder();
    const before = quoteRows();
    await assert.rejects(runOrder(depsFor({ vault: p.url }), orderId as Hex), (err: unknown) => {
      assert.ok(err instanceof Error && !(err instanceof CheckFailure), `not a refusal by status: ${String(err)}`);
      assert.equal(err.message, 'mandate: HTTP 503');
      return true;
    });
    assert.equal(quoteRows(), before, 'a quote was asked for');
  } finally {
    p.server.close();
  }
});

test('a buyer clock one second behind the quotes: TIME_ORDER before anything is stored or sent, and a later run with the clock in step reaches SETTLEABLE', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    const { orderId } = w.newOrder();
    const d = depsFor({ vault: pv.url });
    const behind = { ...d, clock: { nowSeconds: () => w.clock.nowSeconds() - 1n } };
    await refused(runOrder(behind, orderId as Hex), 'TIME_ORDER', 'quotedAt <= acceptedAt');
    assert.equal(storedReleases(d), 0, 'a body that fails the time order was stored');
    assert.equal(posts(pv.seen, /^\/release$/), 0, 'a release was sent');
    const out = await runOrder(d, orderId as Hex);
    assert.equal(out.outcome, 'SETTLEABLE');
  } finally {
    pv.server.close();
  }
});

/** A vault proxy that replaces the bank's 200 answer to the forwarded result. */
async function bankAnswers(change: (body: { orderId: string; status: string }) => object) {
  return proxy(w.urls.vault, (s, a) => (s.method === 'POST' && /^\/orders\/[^/]+\/result$/.test(s.url) && a.status === 200 ? JSON.stringify(change(JSON.parse(a.text))) : undefined));
}

for (const [what, change, code, subject] of [
  ['an empty object', () => ({}), 'LINK_MISMATCH', 'bank.orderId'],
  ['the status for the other verdict', (b: { orderId: string; status: string }) => ({ ...b, status: b.status === 'CHECK_MATCHED' ? 'HOLD_FOR_MANUAL_CALLBACK' : 'CHECK_MATCHED' }), 'STATUS_MISMATCH', 'bank.status'],
  ['another order', (b: { orderId: string; status: string }) => ({ ...b, orderId: `0x${'2'.repeat(64)}` }), 'LINK_MISMATCH', 'bank.orderId'],
] as const) {
  test(`a bank answer to the result that holds ${what}: ${code}, no SETTLEABLE outcome`, async () => {
    setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
    setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
    const pv = await bankAnswers(change);
    try {
      const { orderId } = w.newOrder();
      await refused(runOrder(depsFor({ vault: pv.url }), orderId as Hex), code, subject);
      assert.equal(posts(pv.seen, /\/result$/), 1, 'the result was not forwarded');
    } finally {
      pv.server.close();
    }
  });
}

/** Rewrites the stored body: `change` edits the acceptance message, which the buyer re-signs, and the request is re-signed to match it unless `keepRequest`. */
function restore(d: BuyerDeps, orderId: Hex, change: (a: Record<string, unknown>) => object, keepRequest = false): void {
  const row = d.store.prepare('SELECT body FROM releases WHERE order_id = ?').get(orderId.toLowerCase()) as { body: string };
  const body = JSON.parse(row.body) as { acceptance: unknown; releaseRequest: unknown };
  const acceptance = parseSigned('OrderAcceptance', body.acceptance);
  const message = { ...acceptance.message, ...change(acceptance.message as unknown as Record<string, unknown>) } as typeof acceptance.message;
  body.acceptance = signedToWire('OrderAcceptance', signRecord(w.domain, 'OrderAcceptance', message, w.keys.buyer));
  if (!keepRequest) {
    const request = parseSigned('ReleaseRequest', body.releaseRequest);
    body.releaseRequest = signedToWire('ReleaseRequest', signRecord(w.domain, 'ReleaseRequest', { ...request.message, acceptanceHash: digestOf(w.domain, 'OrderAcceptance', message) }, w.keys.buyer));
  }
  d.store.prepare('UPDATE releases SET body = ? WHERE order_id = ?').run(JSON.stringify(body), orderId.toLowerCase());
}

test('a restart whose stored acceptance, signed by the buyer, carries another considered-quotes root: LINK_MISMATCH, the stored body is not sent', async () => {
  const { orderId, d } = await storedThenStopped();
  restore(d, orderId, () => ({ consideredQuotesRoot: `0x${'3'.repeat(64)}` }));
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    await refused(runOrder({ ...d, vaultUrl: pv.url }, orderId), 'LINK_MISMATCH', 'acceptance.consideredQuotesRoot');
    assert.equal(posts(pv.seen, /^\/release$/), 0, 'the stored body was sent');
  } finally {
    pv.server.close();
  }
});

test('a restart whose stored request, signed by the buyer, names another acceptance: LINK_MISMATCH, the stored body is not sent', async () => {
  const { orderId, d } = await storedThenStopped();
  restore(d, orderId, (a) => ({ acceptedAt: (a.acceptedAt as bigint) + 1n }), true);
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    await refused(runOrder({ ...d, vaultUrl: pv.url }, orderId), 'LINK_MISMATCH', 'releaseRequest.acceptanceHash');
    assert.equal(posts(pv.seen, /^\/release$/), 0, 'the stored body was sent');
  } finally {
    pv.server.close();
  }
});

test('a body stored without its context, as scripts/smoke-release.ts stores one, is refused and not sent', async () => {
  const { orderId, d } = await storedThenStopped();
  d.store.prepare('DELETE FROM release_context WHERE order_id = ?').run(orderId.toLowerCase());
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    await assert.rejects(runOrder({ ...d, vaultUrl: pv.url }, orderId), (err: unknown) => err instanceof BuyerError && /stored for this order without its context/.test(err.message));
    assert.equal(posts(pv.seen, /^\/release$/), 0, 'the stored body was sent');
  } finally {
    pv.server.close();
  }
});

/** A clock that reads the world clock, plus `jump` seconds from its `from`th read on (1-based). */
function jumpingClock(from: number, jump: bigint) {
  let reads = 0;
  return { nowSeconds: () => (++reads >= from ? w.clock.nowSeconds() + jump : w.clock.nowSeconds()) };
}

for (const [bound, ttl, jump, code, subject] of [
  ['the quote', 600, 601n, 'QUOTE_EXPIRED', 'releaseRequest.requestedAt <= quoteExpiry'],
  ['the mandate', 7200, 3601n, 'MANDATE_EXPIRED', 'releaseRequest.requestedAt <= expiry'],
] as const) {
  test(`a buyer clock that jumps past ${bound}'s expiry between the acceptance and the request: ${code} before anything is stored or sent, and a later run quotes again and reaches SETTLEABLE`, async () => {
    setQuotePolicy(w.providerDb.alpha, { fee: '3000000', requiredFields: ALLOWED, quoteTtlSeconds: ttl });
    setQuotePolicy(w.providerDb.beta, { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: ttl });
    const pv = await proxy(w.urls.vault, () => undefined);
    try {
      const { orderId } = w.newOrder();
      const d = depsFor({ vault: pv.url });
      // Reads: 1 eligibility, 2 acceptedAt, 3 requestedAt.
      await refused(runOrder({ ...d, clock: jumpingClock(3, jump) }, orderId as Hex), code, subject);
      assert.equal(storedReleases(d), 0, 'a body the vault can never release was stored');
      assert.equal(posts(pv.seen, /^\/release$/), 0, 'a release was sent');
      const quotesBefore = quoteRows();
      const out = await runOrder(d, orderId as Hex);
      assert.equal(out.outcome, 'SETTLEABLE');
      assert.equal(quoteRows(), quotesBefore + 2, 'the later run did not quote again');
    } finally {
      pv.server.close();
    }
  });
}

/**
 * Runs the buyer in a world whose clock reads `belowMax` seconds before 2^63 - 1, both providers
 * quoting for `ttl` seconds, with the buyer's clock reading `jump` seconds ahead from its `from`th
 * read on; expects the refusal, that the buyer's signer was never called, and that nothing was stored or sent.
 */
async function nearTheEnd(
  belowMax: bigint,
  ttl: number,
  jump: { from: number; by: bigint },
  code: string,
  subject: string,
  quotesAsked = true,
  rogue: (near: Awaited<ReturnType<typeof startWorld>>) => { vault?: Rewrite; alpha?: Rewrite } = () => ({}),
): Promise<void> {
  const near = await startWorld();
  try {
    near.clock.advance(MAX_SECONDS - belowMax - near.clock.nowSeconds());
    setQuotePolicy(near.providerDb.alpha, { fee: '3000000', requiredFields: ALLOWED, quoteTtlSeconds: ttl });
    setQuotePolicy(near.providerDb.beta, { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: ttl });
    const r = rogue(near);
    const pv = await proxy(near.urls.vault, r.vault ?? (() => undefined));
    const pa = await proxy(near.urls.alpha, r.alpha ?? (() => undefined));
    try {
      const { orderId } = near.newOrder();
      const store = openStore(':memory:');
      migrateBuyerStore(store);
      let reads = 0;
      const clock = { nowSeconds: () => (++reads >= jump.from ? near.clock.nowSeconds() + jump.by : near.clock.nowSeconds()) };
      let signed = 0;
      const sign: typeof signRecord = (...a) => { signed += 1; return signRecord(...a); };
      const d: BuyerDeps = { domain: near.domain, clock, pinned: near.pinned, buyerKey: near.keys.buyer, vaultUrl: pv.url, providerUrls: { alpha: pa.url, beta: near.urls.beta }, store, sign };
      const outcome = await runOrder(d, orderId as Hex).then(() => 'the run completed', (err: unknown) => err);
      assert.equal(signed, 0, 'the buyer signed a record before the refusal');
      await refused(Promise.reject(outcome), code, subject);
      assert.equal(Number((store.prepare('SELECT COUNT(*) AS n FROM releases').get() as { n: number }).n), 0, 'a body the vault can never release was stored');
      assert.equal(posts(pv.seen, /^\/release$/), 0, 'a release was sent');
      const quotes = (['alpha', 'beta'] as const).reduce((n, p) => n + Number((near.providerDb[p].prepare('SELECT COUNT(*) AS n FROM quotes').get() as { n: number }).n), 0);
      assert.equal(quotes > 0, quotesAsked, quotesAsked ? 'no quote was asked' : 'a quote was asked for a mandate the vault can never honour');
    } finally {
      pv.server.close();
      pa.server.close();
    }
  } finally {
    near.close();
  }
}

const NO_JUMP = { from: Number.MAX_SAFE_INTEGER, by: 0n };

test('a mandate whose signed expiry is past 2^63 - 1, signed by the bank key outside the bank: MALFORMED on the mandate, refused by the wire bound before any quote is asked or anything is stored or sent', async () => {
  // The bank signs nothing past the bound, so the vault's answer carries a mandate re-signed with the
  // bank key and an expiry of 2^63.
  await nearTheEnd(5_000n, 600, NO_JUMP, 'MALFORMED', 'mandate', false, (near) => ({
    vault: (seen, answer) => {
      if (seen.method !== 'GET' || !seen.url.endsWith('/mandate')) return undefined;
      const body = JSON.parse(answer.text) as { mandate: unknown };
      const m = parseSigned('Mandate', body.mandate);
      return JSON.stringify({ ...body, mandate: signedToWire('Mandate', signUnbounded(near.domain, 'Mandate', { ...m.message, expiry: MAX_SECONDS + 1n }, near.keys.bank)) });
    },
  }));
});

test('a quote whose signed expiry is past 2^63 - 1, signed by alpha\'s key outside its service: MALFORMED on that quote, refused by the wire bound before anything is stored or sent', async () => {
  // Alpha's service signs nothing past the bound, so its answer carries a quote re-signed with its key
  // and an expiry of 2^63.
  await nearTheEnd(5_000n, 600, NO_JUMP, 'MALFORMED', 'alpha', true, (near) => ({
    alpha: (seen, answer) => {
      if (seen.method !== 'POST' || seen.url !== '/quote' || answer.status !== 200) return undefined;
      const body = JSON.parse(answer.text) as { quote: unknown };
      const q = parseSigned('QuoteEnvelope', body.quote);
      return JSON.stringify({ ...body, quote: signedToWire('QuoteEnvelope', signUnbounded(near.domain, 'QuoteEnvelope', { ...q.message, quoteExpiry: MAX_SECONDS + 1n }, near.keys.alpha)) });
    },
  }));
});

for (const [what, from, subject] of [
  ['the acceptance', 2, 'acceptance.acceptedAt <= 2^63 - 1'],
  ['the request', 3, 'releaseRequest.requestedAt <= 2^63 - 1'],
] as const) {
  test(`a buyer clock that reads past 2^63 - 1 for ${what}, with every signed expiry within it: CLOCK_OUT_OF_RANGE before ${what} is signed, and nothing stored or sent`, async () => {
    // Reads: 1 eligibility, 2 acceptedAt, 3 requestedAt. Every expiry lies at least 2,000 seconds before the end.
    await nearTheEnd(8_000n, 6_000, { from, by: 8_001n }, 'CLOCK_OUT_OF_RANGE', subject);
  });
}

test('a restart whose stored quote, signed by its provider, carries an expiry past 2^63 - 1: the store refuses the row by its fixed message, and the stored body is not sent', async () => {
  const { orderId, d } = await storedThenStopped();
  const row = d.store.prepare('SELECT body FROM releases WHERE order_id = ?').get(orderId.toLowerCase()) as { body: string };
  const body = JSON.parse(row.body) as { quotes: unknown[] };
  const beta = parseSigned('QuoteEnvelope', body.quotes[1]);
  body.quotes[1] = signedToWire('QuoteEnvelope', signUnbounded(w.domain, 'QuoteEnvelope', { ...beta.message, quoteExpiry: MAX_SECONDS + 1n }, w.keys.beta));
  d.store.prepare('UPDATE releases SET body = ? WHERE order_id = ?').run(JSON.stringify(body), orderId.toLowerCase());
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    await assert.rejects(runOrder({ ...d, vaultUrl: pv.url }, orderId), (err: unknown) => err instanceof StoredRecordError && err.message === 'a stored record is outside the shape or bounds of its type');
    assert.equal(posts(pv.seen, /^\/release$/), 0, 'the stored body was sent');
  } finally {
    pv.server.close();
  }
});

// Every path by which a mandate or a quote reaches the buyer, each sent a correctly signed record with
// one time of 2^63. The record reader (parseSigned) refuses it on every path, so the buyer's checks
// hold no second copy of its bound on these four times.
const PAST_BOUND = [
  ['mandate', 'issuedAt'],
  ['mandate', 'expiry'],
  ['alpha', 'quotedAt'],
  ['alpha', 'quoteExpiry'],
  ['beta', 'quotedAt'],
  ['beta', 'quoteExpiry'],
] as const;
type PastBound = (typeof PAST_BOUND)[number];

/** Signs `wire` again with its issuer's key and `field` at 2^63. */
function pastBound([record, field]: PastBound, wire: unknown): unknown {
  const name = record === 'mandate' ? 'Mandate' : 'QuoteEnvelope';
  const key = record === 'mandate' ? w.keys.bank : w.keys[record];
  const message = { ...parseSigned(name, wire).message, [field]: MAX_SECONDS + 1n } as RecordMessage<typeof name>;
  return signedToWire(name, signUnbounded(w.domain, name, message, key));
}

/** The stored body with one time at 2^63 and every later record linked to it and signed again, so that time is all that is wrong. */
function bodyPastBound(d: BuyerDeps, orderId: Hex, at: PastBound): string {
  const row = d.store.prepare('SELECT body FROM releases WHERE order_id = ?').get(orderId.toLowerCase()) as { body: string };
  const body = JSON.parse(row.body) as { mandate: unknown; quotes: unknown[]; acceptance: unknown; releaseRequest: unknown };
  const [record, field] = at;
  const mandate = { ...parseSigned('Mandate', body.mandate).message, ...(record === 'mandate' ? { [field]: MAX_SECONDS + 1n } : {}) };
  const mandateHash = digestOf(w.domain, 'Mandate', mandate);
  const quotes = (['alpha', 'beta'] as const).map((p, i) => ({ ...parseSigned('QuoteEnvelope', body.quotes[i]).message, mandateHash, ...(record === p ? { [field]: MAX_SECONDS + 1n } : {}) }));
  const digests = quotes.map((q) => digestOf(w.domain, 'QuoteEnvelope', q));
  // Alpha's is the lower fee in storedThenStopped, so alpha's quote is the selected one.
  const acceptance = { ...parseSigned('OrderAcceptance', body.acceptance).message, mandateHash, selectedQuoteHash: digests[0]!, consideredQuotesRoot: consideredQuotesRoot(digests) };
  const request = { ...parseSigned('ReleaseRequest', body.releaseRequest).message, acceptanceHash: digestOf(w.domain, 'OrderAcceptance', acceptance) };
  return JSON.stringify({
    ...body,
    mandate: signedToWire('Mandate', signUnbounded(w.domain, 'Mandate', mandate, w.keys.bank)),
    quotes: quotes.map((q, i) => signedToWire('QuoteEnvelope', signUnbounded(w.domain, 'QuoteEnvelope', q, i === 0 ? w.keys.alpha : w.keys.beta))),
    acceptance: signedToWire('OrderAcceptance', signRecord(w.domain, 'OrderAcceptance', acceptance, w.keys.buyer)),
    releaseRequest: signedToWire('ReleaseRequest', signRecord(w.domain, 'ReleaseRequest', request, w.keys.buyer)),
  });
}

for (const at of PAST_BOUND) {
  const [record, field] = at;
  const from = record === 'mandate' ? 'the bank' : `provider ${record}`;

  test(`path from ${from}: ${record}.${field} = 2^63, correctly signed, is refused by the record reader, and nothing is stored or sent`, async () => {
    setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
    setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
    const sent: unknown[] = [];
    const rewrite: Rewrite = (s, a) => {
      if (a.status !== 200 || !(record === 'mandate' ? s.method === 'GET' && s.url.endsWith('/mandate') : s.method === 'POST' && s.url === '/quote')) return undefined;
      const body = JSON.parse(a.text) as Record<string, unknown>;
      const key = record === 'mandate' ? 'mandate' : 'quote';
      sent.push(pastBound(at, body[key]));
      return JSON.stringify({ ...body, [key]: sent[0] });
    };
    const pv = await proxy(w.urls.vault, record === 'mandate' ? rewrite : () => undefined);
    const pp = record === 'mandate' ? undefined : await proxy(w.urls[record], rewrite);
    try {
      const { orderId } = w.newOrder();
      const d = depsFor({ vault: pv.url, ...(pp === undefined ? {} : { [record]: pp.url }) });
      await refused(runOrder(d, orderId as Hex), 'MALFORMED', record);
      assert.equal(sent.length, 1, 'the record past the bound was not sent');
      // The buyer reports the reader's refusal as MALFORMED; this is the reader's own error on the record it was sent.
      const name = record === 'mandate' ? 'Mandate' : 'QuoteEnvelope';
      assert.throws(() => parseSigned(name, sent[0]), (err: unknown) => err instanceof WireError && err.message === `${name}.${field}: out of range`);
      assert.equal(storedReleases(d), 0);
      assert.equal(posts(pv.seen, /^\/release$/), 0, 'a release was sent');
    } finally {
      pv.server.close();
      pp?.server.close();
    }
  });

  test(`path through the release body: ${record}.${field} = 2^63, every record linked and correctly signed, is refused by the record reader in releaseContext`, async () => {
    const { orderId, d } = await storedThenStopped();
    const subject = { mandate: 'mandate', alpha: 'quotes[0]', beta: 'quotes[1]' }[record];
    const text = bodyPastBound(d, orderId, at);
    await refused((async () => releaseContext(w.domain, w.pinned, 'alpha', text))(), 'MALFORMED', subject);
  });

  test(`path from the buyer's own store on a restart: ${record}.${field} = 2^63, every record linked and correctly signed, is refused when the row is read, and the stored body is not sent`, async () => {
    const { orderId, d } = await storedThenStopped();
    d.store.prepare('UPDATE releases SET body = ? WHERE order_id = ?').run(bodyPastBound(d, orderId, at), orderId.toLowerCase());
    const pv = await proxy(w.urls.vault, () => undefined);
    try {
      await assert.rejects(runOrder({ ...d, vaultUrl: pv.url }, orderId), (err: unknown) => err instanceof StoredRecordError);
      assert.equal(posts(pv.seen, /^\/release$/), 0, 'the stored body was sent');
    } finally {
      pv.server.close();
    }
  });
}

/** A vault front that forwards everything except POST /release, which it answers 503 without forwarding. */
function holdRelease(): Promise<{ url: string; server: Server }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.method === 'POST' && req.url === '/release') {
      res.writeHead(503, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    const init: RequestInit = { method: req.method! };
    if (req.method === 'POST') Object.assign(init, { body: Buffer.concat(chunks).toString('utf8'), headers: { 'content-type': 'application/json' } });
    const upstream = await fetch(`${w.urls.vault}${req.url}`, init);
    res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(await upstream.text());
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server })));
}

test('a stored body the vault refuses as past the quote expiry: STORED_BODY_UNUSABLE QUOTE_EXPIRED on this run and the next, and the vault reserves nothing', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const held = await holdRelease();
  const { orderId } = w.newOrder();
  const d = depsFor({ vault: held.url });
  try {
    await assert.rejects(runOrder(d, orderId as Hex), (err: unknown) => err instanceof BuyerError && err.message === 'release: HTTP 503');
  } finally {
    held.server.close();
  }
  assert.equal(storedReleases(d), 1);
  w.clock.advance(601n);
  const pv = await proxy(w.urls.vault, () => undefined);
  try {
    for (let run = 0; run < 2; run += 1) {
      await assert.rejects(runOrder({ ...d, vaultUrl: pv.url }, orderId as Hex), (err: unknown) => {
        assert.ok(err instanceof StoredBodyUnusable, `not STORED_BODY_UNUSABLE: ${String(err)}`);
        assert.equal(err.message, 'release: STORED_BODY_UNUSABLE QUOTE_EXPIRED');
        return true;
      });
    }
    assert.equal(posts(pv.seen, /^\/release$/), 2);
    assert.equal(w.vaultDb.prepare('SELECT COUNT(*) AS n FROM reservations WHERE order_id = ?').get(orderId.toLowerCase())!.n, 0);
  } finally {
    pv.server.close();
  }
});

test('a refusal code outside the known set is printed as UNKNOWN, and the code itself is not printed', async () => {
  const marker = 'SYNTHETIC_MARKER';
  const p = await proxy(w.urls.vault, (s) => (s.method === 'GET' && s.url.endsWith('/mandate') ? { status: 503, text: JSON.stringify({ code: marker }) } : undefined));
  try {
    const { orderId } = w.newOrder();
    await assert.rejects(runOrder(depsFor({ vault: p.url }), orderId as Hex), (err: unknown) => {
      assert.ok(err instanceof BuyerError);
      assert.equal(err.message, 'mandate: HTTP 503 UNKNOWN');
      return true;
    });
  } finally {
    p.server.close();
  }
});
