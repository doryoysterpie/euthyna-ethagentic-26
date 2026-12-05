// T9a: the acknowledgement is lost after the provider commits /deliver. A proxy sits on beta's route,
// forwards every request, and for a chosen /deliver drops the response after beta has answered, so the
// release service never sees the acknowledgement. All services share one manual clock; before
// settlement the next Anvil block is stamped just after that clock. Also checks the /deliver payload
// (8c): only the two permitted values and their salts leave the vault.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { canonicalValue, invoiceFields, type FieldName } from '@euthyna/shared';
import { createPublicClient, http, type Hex } from 'viem';
import { localDevAccount } from '../src/chain/contracts.ts';
import type { WireAuditBundle } from '../src/buyer/flow.ts';
import { readBack, settle } from '../src/chain/settle.ts';
import { checkCount } from '../src/provider/store.ts';
import { parseSigned } from '../src/records/wire.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { readOrder } from '../src/vault/orders.ts';
import { startAnvil, vaultAbi, type Chain } from './anvil.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let chain: Chain;
let proxy: Server;
let drop = false;
let reservationDecision: (() => void) | undefined;
let beforeTransport: (() => Promise<void>) | undefined;
const delivers: string[] = [];

before(async () => {
  chain = await startAnvil();
  w = await startWorld({
    deployVault: chain.deployVault,
    outboundOptions: { timeoutMs: 30_000 },
    onReservationDecision: () => reservationDecision?.(),
    async outboundFetch(input, init) {
      await beforeTransport?.();
      return fetch(input, init);
    },
  });
  proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const isDeliver = req.method === 'POST' && req.url === '/deliver';
    if (isDeliver) delivers.push(body);
    const upstream = await fetch(`${w.urls.beta}${req.url}`, {
      method: req.method ?? 'GET',
      headers: { 'content-type': 'application/json' },
      ...(req.method === 'POST' ? { body } : {}),
    });
    const text = await upstream.text();
    if (isDeliver && drop) {
      drop = false;
      res.destroy(); // beta has committed the delivery; its answer never reaches the vault
      return;
    }
    res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(text);
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  seedRoutes(w.vaultDb, [
    { providerSigner: w.pinned.providers.alpha.signer, baseUrl: w.urls.alpha, payoutAddress: w.pinned.providers.alpha.payout },
    { providerSigner: w.pinned.providers.beta.signer, baseUrl: url, payoutAddress: w.pinned.providers.beta.payout },
  ]);
});
after(() => {
  proxy?.close();
  w?.close();
  chain?.stop();
});

const release = (body: unknown) => w.call(`${w.urls.vault}/release`, 'POST', body);

async function overlap(body: unknown) {
  const entered = Promise.withResolvers<void>();
  const both = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error('overlap checkpoint timed out')), 15_000);
  let decisions = 0;
  reservationDecision = () => { if (++decisions === 2) both.resolve(); };
  beforeTransport = () => { entered.resolve(); return resume.promise; };
  const requests = [release(body)];
  try {
    await Promise.race([entered.promise, deadline.promise]);
    requests.push(release(body));
    await Promise.race([both.promise, deadline.promise]);
    assert.equal(decisions, 2, 'both requests reached the reservation decision');
  } finally {
    clearTimeout(timer);
    reservationDecision = undefined;
    beforeTransport = undefined;
    resume.resolve();
    await Promise.allSettled(requests);
  }
  return Promise.all(requests) as Promise<[Awaited<ReturnType<typeof release>>, Awaited<ReturnType<typeof release>>]>;
}

async function betaOrder() {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const body = w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });
  return { ...o, acceptance, request, body };
}

/** The first /deliver commits at beta and its response is dropped. */
async function firstAttemptLost(body: unknown, orderId: Hex) {
  drop = true;
  const sentBefore = delivers.length;
  const deliveriesBefore = w.counts().betaDeliveries;
  const first = await release(body);
  assert.equal(first.status, 502, first.text);
  assert.equal(JSON.parse(first.text).code, 'PROVIDER_UNREACHABLE');
  assert.equal(delivers.length - sentBefore, 1);
  assert.equal(w.counts().betaDeliveries - deliveriesBefore, 1, 'beta committed the delivery');
  const row = readReservation(w.vaultDb, orderId);
  assert.equal(row?.state, 'RESERVED');
  assert.equal(row?.receiptJson, null);
}

test('T9a case 1: after quote expiry, overlapping retries fetch the stored ack, one check, settled once', async () => {
  const o = await betaOrder();
  await firstAttemptLost(o.body, o.orderId);
  const quoteExpiry = o.qb.quote.message.quoteExpiry;
  const mandateExpiry = o.mandate.message.expiry;
  const advance = quoteExpiry - w.clock.nowSeconds() + 1n;
  w.clock.advance(advance);
  try {
    assert.ok(w.clock.nowSeconds() > quoteExpiry && w.clock.nowSeconds() < mandateExpiry);
    const sentBefore = delivers.length;
    const before = w.transported.length;
    const [r1, r2] = await overlap(o.body);
    assert.equal(w.transported.slice(before).filter(t => t.path.endsWith('/ack')).length, 1, 'one stored acknowledgement lookup');
    assert.equal(r1.status, 200, r1.text);
    assert.ok(r1.text === r2.text, 'both retries return the same bytes');
    assert.equal(delivers.length, sentBefore, 'no value was resent');
    const { receipt, ack } = JSON.parse(r1.text) as { receipt: unknown; ack: unknown };
    const authorizedAt = parseSigned('ReleaseReceipt', receipt).message.authorizedAt;
    assert.ok(authorizedAt <= quoteExpiry, 'the receipt carries the original authorizedAt');
    assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'DELIVERED');

    const checksBefore = checkCount(w.providerDb.beta);
    const [v1, v2] = await Promise.all([
      w.call(`${w.urls.beta}/verify`, 'POST', { receipt }),
      w.call(`${w.urls.beta}/verify`, 'POST', { receipt }),
    ]);
    assert.equal(v1.status, 200, v1.text);
    assert.equal(v1.text, v2.text);
    assert.equal(checkCount(w.providerDb.beta) - checksBefore, 1n);
    const verified = JSON.parse(v1.text) as { result: unknown; opening: { verdictCode: number; resultOutcomeSalt: Hex } };

    const stored = readOrder(w.vaultDb, o.orderId);
    assert.ok(stored, 'stored mandate missing');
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
        mandate: { allowedNames: [...stored.allowedFields], mandatePolicySalt: stored.mandatePolicySalt },
        alpha: { requiredNames: o.qa.opening.requiredFields, quoteFieldsSalt: o.qa.opening.quoteFieldsSalt },
        beta: { requiredNames: o.qb.opening.requiredFields, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt },
        result: verified.opening,
      },
      domain: { ...w.domain },
      decisionRationale: '',
    };
    const payout = w.pinned.providers.beta.payout;
    const balanceBefore = await chain.balanceOf(payout);
    const stamp = await chain.alignBlockTime(w.clock);
    assert.ok(stamp > quoteExpiry && stamp <= mandateExpiry);
    const s = await settle({ rpcUrl: chain.rpcUrl, manifest: chain.manifest!, vaultAbi, account: localDevAccount(31337), bundle });
    const block = await createPublicClient({ transport: http(chain.rpcUrl) }).getBlock({ blockNumber: s.blockNumber });
    assert.ok(block.timestamp > quoteExpiry, 'settled after quote expiry');
    const facts = await readBack({ rpcUrl: chain.rpcUrl, manifest: chain.manifest!, vaultAbi, bundle, txHash: s.txHash });
    assert.equal(facts.anchoredEvidence, facts.recomputedEvidence);
    assert.equal((await chain.balanceOf(payout)) - balanceBefore, o.qb.quote.message.fee);
    assert.equal(delivers.length - sentBefore, 0);
  } finally {
    w.clock.advance(-advance);
  }
});

test('T9a case 2: after mandate expiry the identical retry still returns the evidence and sends no value', async () => {
  const o = await betaOrder();
  await firstAttemptLost(o.body, o.orderId);
  const advance = o.mandate.message.expiry - w.clock.nowSeconds() + 1n;
  w.clock.advance(advance);
  try {
    const sentBefore = delivers.length;
    const retry = await release(o.body);
    assert.equal(retry.status, 200, retry.text);
    const { receipt, ack } = JSON.parse(retry.text) as { receipt: unknown; ack: unknown };
    parseSigned('ReleaseReceipt', receipt);
    parseSigned('DeliveryAck', ack);
    assert.equal(delivers.length, sentBefore, 'zero field bytes after mandate expiry');
  } finally {
    w.clock.advance(-advance);
  }
});

test('T9a case 3: two overlapping first requests make one reservation and one stored delivery, same bytes', async () => {
  const o = await betaOrder();
  const before = w.counts();
  const at = w.transported.length;
  const [r1, r2] = await overlap(o.body);
  const sent = w.transported.slice(at);
  assert.equal(sent.filter(t => t.path === '/deliver').length, 1, 'one delivery send');
  assert.equal(sent.filter(t => t.path.endsWith('/ack')).length, 0, 'overlapping first requests share the delivery');
  assert.equal(r1.status, 200, r1.text);
  assert.ok(r1.text === r2.text, 'both first requests return the same bytes');
  const after = w.counts();
  assert.equal(after.reservations - before.reservations, 1);
  assert.equal(after.betaDeliveries - before.betaDeliveries, 1);
});

test('8c: the /deliver payload holds the two permitted values and salts and none of the other seven', async () => {
  const o = await betaOrder();
  const sentBefore = delivers.length;
  const res = await release(o.body);
  assert.equal(res.status, 200, res.text);
  assert.equal(delivers.length - sentBefore, 1);
  const payloadText = delivers.at(-1)!;
  const payload = JSON.parse(payloadText) as { fields: Array<{ name: FieldName; value: unknown; fieldValueSalt: Hex }> };
  const order = readOrder(w.vaultDb, o.orderId)!;
  assert.deepEqual(payload.fields.map((f) => f.name).sort(), [...ALLOWED].sort());
  for (const f of payload.fields) assert.equal(f.fieldValueSalt, order.salts[f.name]);
  for (const name of invoiceFields.filter((n) => !ALLOWED.includes(n))) {
    assert.ok(!payloadText.includes(order.salts[name].slice(2)), `salt of ${name} left the vault`);
    assert.ok(!payloadText.includes(canonicalValue(order.invoice, name)), `value of ${name} left the vault`);
  }
});
