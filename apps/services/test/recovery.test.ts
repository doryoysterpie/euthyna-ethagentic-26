// T9b to T9d: a response lost at each later step of an order, and the identical retry.
// A proxy sits on beta's route and another in front of the release service. Each forwards every
// request and counts what reaches beta; on demand it drops one response after the upstream has
// answered (the upstream has committed), or drops one request before it reaches the upstream.
// All services share one manual clock; before settlement the next Anvil block is stamped just
// after that clock.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { zeroHash, type Hex } from 'viem';
import { localDevAccount } from '../src/chain/contracts.ts';
import type { WireAuditBundle } from '../src/buyer/flow.ts';
import { readBack, settle } from '../src/chain/settle.ts';
import { checkCount } from '../src/provider/store.ts';
import { readOrder } from '../src/vault/orders.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { startAnvil, vaultAbi, type Chain } from './anvil.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let chain: Chain;

interface Proxy {
  url: string;
  server: Server;
  /** Every request forwarded upstream, as `METHOD path`. */
  forwarded: string[];
  /** Drop the response to the next request for `path` after the upstream answers; its body is kept in `dropped`. */
  dropAfter?: string | undefined;
  /** Drop the next request for `path` before it reaches the upstream. */
  dropBefore?: string | undefined;
  dropped?: string;
}

async function startProxy(upstream: () => string): Promise<Proxy> {
  const p = { forwarded: [] } as unknown as Proxy;
  p.server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    if (p.dropBefore !== undefined && req.url === p.dropBefore) {
      p.dropBefore = undefined;
      res.destroy(); // the request never reaches the upstream
      return;
    }
    p.forwarded.push(`${req.method} ${req.url}`);
    const up = await fetch(`${upstream()}${req.url}`, {
      method: req.method ?? 'GET',
      headers: { 'content-type': 'application/json' },
      ...(req.method === 'POST' ? { body } : {}),
    });
    const text = await up.text();
    if (p.dropAfter !== undefined && req.url === p.dropAfter) {
      p.dropAfter = undefined;
      p.dropped = text;
      res.destroy(); // the upstream has answered; its answer never reaches the caller
      return;
    }
    res.writeHead(up.status, { 'content-type': 'application/json' }).end(text);
  });
  await new Promise<void>((r) => p.server.listen(0, '127.0.0.1', r));
  p.url = `http://127.0.0.1:${(p.server.address() as AddressInfo).port}`;
  return p;
}

let beta: Proxy;
let vault: Proxy;

before(async () => {
  chain = await startAnvil();
  w = await startWorld({ deployVault: chain.deployVault });
  beta = await startProxy(() => w.urls.beta);
  vault = await startProxy(() => w.urls.vault);
  seedRoutes(w.vaultDb, [
    { providerSigner: w.pinned.providers.alpha.signer, baseUrl: w.urls.alpha, payoutAddress: w.pinned.providers.alpha.payout },
    { providerSigner: w.pinned.providers.beta.signer, baseUrl: beta.url, payoutAddress: w.pinned.providers.beta.payout },
  ]);
});
after(() => {
  beta?.server.close();
  vault?.server.close();
  w?.close();
  chain?.stop();
});

/** A fetch whose connection is dropped resolves to `lost`. */
async function call(url: string, body: unknown): Promise<{ status: number; text: string } | 'lost'> {
  try {
    return await w.call(url, 'POST', body);
  } catch {
    return 'lost';
  }
}

async function betaOrder() {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const body = w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });
  return { ...o, acceptance, request, body };
}
type Order = Awaited<ReturnType<typeof betaOrder>>;

const toBeta = (since: number, what?: string) => beta.forwarded.slice(since).filter((r) => what === undefined || r === what).length;

/** Settles the order from its signed records and returns what beta's payout address received. */
async function settleOnce(o: Order, receipt: unknown, ack: unknown, verified: { result: unknown; opening: { verdictCode: number; resultOutcomeSalt: Hex } }) {
  const order = readOrder(w.vaultDb, o.orderId);
  assert.ok(order, 'missing stored mandate opening');
  const bundle: WireAuditBundle = {
    records: {
      mandate: o.body.mandate as WireAuditBundle['records']['mandate'],
      alpha: o.qa.quoteWire as WireAuditBundle['records']['alpha'],
      beta: o.qb.quoteWire as WireAuditBundle['records']['beta'],
      acceptance: o.body.acceptance as WireAuditBundle['records']['acceptance'],
      releaseRequest: o.body.releaseRequest as WireAuditBundle['records']['releaseRequest'],
      deliveryAck: ack as WireAuditBundle['records']['deliveryAck'],
      releaseReceipt: receipt as WireAuditBundle['records']['releaseReceipt'],
      result: verified.result as WireAuditBundle['records']['result'],
    },
    openings: {
      mandate: { allowedNames: order.allowedFields, mandatePolicySalt: order.mandatePolicySalt },
      alpha: { requiredNames: o.qa.opening.requiredFields, quoteFieldsSalt: o.qa.opening.quoteFieldsSalt },
      beta: { requiredNames: o.qb.opening.requiredFields, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt },
      result: verified.opening,
    },
    domain: { ...w.domain },
    decisionRationale: '',
  };
  const payout = w.pinned.providers.beta.payout;
  const balanceBefore = await chain.balanceOf(payout);
  await chain.alignBlockTime(w.clock);
  const s = await settle({ rpcUrl: chain.rpcUrl, manifest: chain.manifest!, vaultAbi, account: localDevAccount(31337), bundle });
  const facts = await readBack({ rpcUrl: chain.rpcUrl, manifest: chain.manifest!, vaultAbi, bundle, txHash: s.txHash });
  assert.ok(facts.anchoredEvidence === facts.recomputedEvidence, 'settlement commitment differs');
  return (await chain.balanceOf(payout)) - balanceBefore;
}

test('T9b: receipt response lost: the identical retry returns the stored receipt byte for byte and contacts no provider; one delivery, one check, one payment', async () => {
  const o = await betaOrder();
  const since = beta.forwarded.length;
  vault.dropAfter = '/release';
  assert.ok(await call(`${vault.url}/release`, o.body) === 'lost', 'release response reached caller');
  const lost = vault.dropped!;
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'DELIVERED');
  assert.equal(toBeta(since, 'POST /deliver'), 1);

  const atRetry = beta.forwarded.length;
  const retry = await call(`${vault.url}/release`, o.body);
  assert.ok(retry !== 'lost', 'retry response was lost');
  assert.equal(retry.status, 200);
  assert.ok(retry.text === lost, 'the stored receipt and acknowledgement, byte for byte');
  assert.equal(toBeta(atRetry), 0, 'zero requests to the provider');

  const { receipt, ack } = JSON.parse(retry.text) as { receipt: unknown; ack: unknown };
  const checksBefore = checkCount(w.providerDb.beta);
  const firstVerify = await call(`${beta.url}/verify`, { receipt });
  const retryVerify = await call(`${beta.url}/verify`, { receipt });
  assert.ok(firstVerify !== 'lost' && firstVerify.status === 200, 'first verification failed');
  assert.ok(retryVerify !== 'lost' && retryVerify.status === 200, 'verification retry failed');
  assert.equal(toBeta(atRetry, 'POST /verify'), 2, 'verification requests');
  assert.ok(retryVerify.text === firstVerify.text, 'stored verification bytes differ');
  assert.equal(checkCount(w.providerDb.beta) - checksBefore, 1n, 'one provider check');
  assert.equal(await settleOnce(o, receipt, ack, JSON.parse(retryVerify.text)), o.qb.quote.message.fee);
  assert.equal(toBeta(since, 'POST /deliver'), 1, 'one delivery');
});

test('T9c: /verify response lost: the retry returns the stored result byte for byte and the check counter reads 1; one delivery, one payment', async () => {
  const o = await betaOrder();
  const since = beta.forwarded.length;
  const r = await w.call(`${w.urls.vault}/release`, 'POST', o.body);
  assert.equal(r.status, 200);
  const { receipt, ack } = JSON.parse(r.text) as { receipt: unknown; ack: unknown };

  const checksBefore = checkCount(w.providerDb.beta);
  beta.dropAfter = '/verify';
  assert.ok(await call(`${beta.url}/verify`, { receipt }) === 'lost', 'verification response reached caller');
  const lost = beta.dropped!;
  assert.equal(checkCount(w.providerDb.beta) - checksBefore, 1n, 'beta ran and stored the check');

  const retry = await call(`${beta.url}/verify`, { receipt });
  assert.ok(retry !== 'lost', 'retry response was lost');
  assert.equal(retry.status, 200);
  assert.ok(retry.text === lost, 'the stored result and opening, byte for byte');
  assert.equal(checkCount(w.providerDb.beta) - checksBefore, 1n, 'the check ran once');
  assert.equal(await settleOnce(o, receipt, ack, JSON.parse(retry.text)), o.qb.quote.message.fee);
  assert.equal(toBeta(since, 'POST /deliver'), 1, 'one delivery');
});

test('T9d: the first /deliver never reaches the provider and the mandate expires: the resend is refused 403 MANDATE_EXPIRED, no field byte, row RESERVED, no payment', async () => {
  const o = await betaOrder();
  const since = beta.forwarded.length;
  const deliveriesBefore = w.counts().betaDeliveries;
  const payout = w.pinned.providers.beta.payout;
  const balanceBefore = await chain.balanceOf(payout);
  beta.dropBefore = '/deliver';
  const first = await w.call(`${w.urls.vault}/release`, 'POST', o.body);
  assert.equal(first.status, 502);
  assert.equal(toBeta(since, 'POST /deliver'), 0);
  assert.equal(w.counts().betaDeliveries, deliveriesBefore, 'beta holds nothing');
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'RESERVED');

  const advance = o.mandate.message.expiry - w.clock.nowSeconds() + 1n;
  w.clock.advance(advance);
  try {
    const atRetry = beta.forwarded.length;
    const retry = await w.call(`${w.urls.vault}/release`, 'POST', o.body);
    assert.equal(retry.status, 403);
    assert.ok(JSON.parse(retry.text).code === 'MANDATE_EXPIRED', 'expected mandate expiry');
    const after = beta.forwarded.slice(atRetry);
    assert.ok(after.every((x) => x.startsWith('GET /deliveries/')), 'only the acknowledgement lookup may reach beta');
    assert.equal(toBeta(since, 'POST /deliver'), 0, 'zero field bytes');
    assert.equal(w.counts().betaDeliveries, deliveriesBefore);
    const row = readReservation(w.vaultDb, o.orderId);
    assert.equal(row?.state, 'RESERVED');
    assert.ok(row?.receiptJson === null, 'no receipt, so nothing to settle');
    await assert.rejects(
      settleOnce(o, row.receiptJson, row.ackJson, {
        result: null, opening: { verdictCode: 0, resultOutcomeSalt: zeroHash },
      }),
      { message: 'deliveryAck: expected object' },
    );
    assert.equal(await chain.balanceOf(payout), balanceBefore, 'no payment');
  } finally {
    w.clock.advance(-advance);
  }
});
