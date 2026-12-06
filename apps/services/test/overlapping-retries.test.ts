// Overlapping retries of one signed ReleaseRequest, in each reservation state. A proxy on beta's
// route forwards every request; for a chosen /deliver it can drop beta's answer after beta committed
// (lost acknowledgement) or refuse without forwarding (beta holds no record).
// Every retry resends the same body bytes.

import { overlappingPosts } from './retry-barrier.ts';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { signedToWire } from '../src/records/wire.ts';
import { checkCount } from '../src/provider/store.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let proxy: Server;
let decision: (() => void) | undefined;
let holdLookup: Promise<void> | undefined;
type Mode = 'forward' | 'drop' | 'refuse';
let next: Mode = 'forward';
const N = 20;
const seen = { deliver: 0, ackLookups: 0, all: 0 };

before(async () => {
  w = await startWorld({ onReservationDecision: () => decision?.(), outboundTimeoutMs: 30_000 });
  proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    seen.all += 1;
    const isDeliver = req.method === 'POST' && req.url === '/deliver';
    if (req.method === 'GET' && /\/ack$/.test(req.url ?? '')) {
      seen.ackLookups += 1;
      await holdLookup;
    }
    let mode: Mode = 'forward';
    if (isDeliver) {
      seen.deliver += 1;
      mode = next;
      next = 'forward';
    }
    if (mode === 'refuse') return void res.destroy(); // beta never sees it
    const upstream = await fetch(`${w.urls.beta}${req.url}`, {
      method: req.method ?? 'GET',
      headers: { 'content-type': 'application/json' },
      ...(req.method === 'POST' ? { body } : {}),
    });
    const text = await upstream.text();
    if (mode === 'drop') return void res.destroy(); // beta committed; its answer is lost
    res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(text);
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  seedRoutes(w.vaultDb, [
    { providerSigner: w.pinned.providers.alpha.signer, baseUrl: w.urls.alpha, payoutAddress: w.pinned.providers.alpha.payout },
    { providerSigner: w.pinned.providers.beta.signer, baseUrl: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, payoutAddress: w.pinned.providers.beta.payout },
  ]);
});
after(() => {
  proxy?.close();
  w?.close();
});

const release = (body: unknown) => w.call(`${w.urls.vault}/release`, 'POST', body);
async function overlapping(body: unknown) {
  const allDecided = Promise.withResolvers<void>();
  holdLookup = allDecided.promise;
  let decisions = 0;
  decision = () => { if (++decisions === N) allDecided.resolve(); };
  let beforeDeadline = true;
  const deadline = setTimeout(() => { beforeDeadline = false; allDecided.resolve(); }, 15_000);
  try {
    const replies = await overlappingPosts(w.urls.vault + '/release', body, N);
    assert.ok(beforeDeadline && decisions === N, 'reservation decision barrier');
    return replies;
  } finally {
    clearTimeout(deadline);
    allDecided.resolve();
    decision = undefined;
    holdLookup = undefined;
  }
}
const snapshot = () => ({ ...seen, betaDeliveries: w.counts().betaDeliveries, outbound: w.counts().outbound });

async function betaOrder() {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const body = w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });
  return { ...o, body };
}

/** First attempt fails at the proxy in `mode`; the row stays RESERVED with no receipt. */
async function firstAttempt(o: Awaited<ReturnType<typeof betaOrder>>, mode: 'drop' | 'refuse') {
  next = mode;
  const before = snapshot();
  const r = await release(o.body);
  assert.equal(r.status, 502);
  assert.equal(snapshot().betaDeliveries - before.betaDeliveries, mode === 'drop' ? 1 : 0);
  const row = readReservation(w.vaultDb, o.orderId);
  assert.equal(row?.state, 'RESERVED');
  assert.ok(row?.receipt === null, 'reservation has a receipt');
}

const allSame = (rs: { status: number; text: string }[], status: number) => {
  assert.ok(rs.every((r) => r.status === status), 'unexpected retry status');
  assert.equal(new Set(rs.map((r) => r.text)).size, 1, 'responses differ');
};

test('retry RESERVED, beta holds no record, mandate live: 20 overlapping retries resend once and return identical bytes', async () => {
  const o = await betaOrder();
  await firstAttempt(o, 'refuse');
  const before = snapshot();
  const rs = await overlapping(o.body);
  allSame(rs, 200);
  const after = snapshot();
  assert.equal(after.deliver - before.deliver, 1, '/deliver sends');
  assert.equal(after.betaDeliveries - before.betaDeliveries, 1);
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'DELIVERED');
  const receipt = readReservation(w.vaultDb, o.orderId)?.receipt;
  assert.ok(receipt, 'delivered row has no receipt');
  assert.ok(JSON.stringify(signedToWire('ReleaseReceipt', receipt)) === JSON.stringify(JSON.parse(rs[0]!.text).receipt), 'receipt bytes differ');
});

test('retry RESERVED, beta holds no record, after mandate expiry: 20 overlapping retries are refused MANDATE_EXPIRED and no value is sent', async () => {
  const o = await betaOrder();
  await firstAttempt(o, 'refuse');
  const advance = o.mandate.message.expiry - w.clock.nowSeconds() + 1n;
  w.clock.advance(advance);
  try {
    const before = snapshot();
    const rs = await overlapping(o.body);
    allSame(rs, 403);
    assert.ok(JSON.parse(rs[0]!.text).code === 'MANDATE_EXPIRED', 'expected mandate expiry');
    const after = snapshot();
    assert.equal(after.deliver - before.deliver, 0, 'no /deliver after mandate expiry');
    assert.equal(after.betaDeliveries, before.betaDeliveries);
    assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'RESERVED');
    assert.ok(readReservation(w.vaultDb, o.orderId)?.receipt === null, 'reservation has a receipt');
  } finally {
    w.clock.advance(-advance);
  }
});

test('retry RESERVED, acknowledgement lost, after quote expiry: 20 overlapping retries issue one receipt from the stored ack and resend nothing', async () => {
  const o = await betaOrder();
  await firstAttempt(o, 'drop');
  const advance = o.qb.quote.message.quoteExpiry - w.clock.nowSeconds() + 1n;
  w.clock.advance(advance);
  try {
    const before = snapshot();
    const rs = await overlapping(o.body);
    allSame(rs, 200);
    const after = snapshot();
    assert.equal(after.ackLookups - before.ackLookups, 1, 'one acknowledgement lookup');
    assert.equal(after.deliver - before.deliver, 0, 'no value resent');
    assert.equal(after.betaDeliveries, before.betaDeliveries);
    assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'DELIVERED');
  } finally {
    w.clock.advance(-advance);
  }
});

test('retry DELIVERED: 20 overlapping retries return the stored bytes and contact no provider', async () => {
  const o = await betaOrder();
  const first = await release(o.body);
  assert.equal(first.status, 200);
  const before = snapshot();
  const rs = await overlapping(o.body);
  allSame(rs, 200);
  assert.ok(rs[0]!.text === first.text, 'stored response bytes differ');
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'DELIVERED');
  const after = snapshot();
  assert.equal(after.all - before.all, 0, 'requests reached beta');
  assert.equal(after.outbound - before.outbound, 0, 'outbound requests');
});

test('/verify repeated 20 times at once for one deliveryId: identical stored result, the check runs once', async () => {
  const o = await betaOrder();
  const start = seen.deliver;
  const first = await release(o.body);
  assert.equal(seen.deliver - start, 1, 'initial /deliver sends');
  const { receipt } = JSON.parse(first.text) as { receipt: unknown };
  const checks = checkCount(w.providerDb.beta);
  const sends = seen.deliver;
  const vs = await overlappingPosts(w.urls.beta + '/verify', { receipt }, N);
  assert.equal(seen.deliver - sends, 0, 'verification sent a delivery');
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'DELIVERED');
  allSame(vs, 200);
  assert.equal(checkCount(w.providerDb.beta) - checks, 1n);
});
