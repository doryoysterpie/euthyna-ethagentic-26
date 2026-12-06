// Every refusal of every handler, one row each, through the real HTTP routes. Each row builds its
// request, snapshots every column of every row of every table of the vault store and of both
// provider stores, sends the request, and asserts the exact status, the exact body and the exact
// change to storage: none for a refusal made before a reservation. For a refusal made after one,
// each added row is built in full from independent sources and compared column by column: the
// reservation from the request body and the clock, each outbound row from the bytes the transport
// actually received and the clock, and the sqlite_sequence step those rows take. A stub provider stands in for beta where a row needs a provider answer
// that the real provider never gives; the route is restored after the row.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import {
  deliveryId as deliveryIdOf,
  invoiceFields,
  MATCH,
  MISMATCH,
  type DeliveryAck,
  type FieldName,
  type OrderAcceptance,
  type QuoteEnvelope,
  type ReleaseReceipt,
  type ReleaseRequest,
  type VerificationResult,
  commitFieldSet,
} from '@euthyna/shared';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { readQuotePolicy, writeQuotePolicy } from '../src/provider/store.ts';
import { allLeaves } from '../src/records/leaves.ts';
import { digestOf, parseSigned, signedToWire, signRecord, type Signed } from '../src/records/wire.ts';
import { readOrder } from '../src/vault/orders.ts';
import { ALLOWED, startWorld, storeChange, type Transported } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
type Order = Awaited<ReturnType<World['freshOrder']>>;
let w: World;

// ---------------------------------------------------------------------------------------------
// A stub provider: answers as the current row says, or drops the connection.

type StubAnswer = (method: string, path: string, body: Record<string, unknown> | undefined) => { status: number; body: string } | 'drop';
let stub: Server;
let stubUrl = '';
let stubAnswer: StubAnswer = () => 'drop';

before(async () => {
  w = await startWorld();
  stub = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString();
    const answer = stubAnswer(req.method!, req.url!, text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>));
    if (answer === 'drop') {
      req.socket.destroy();
      return;
    }
    res.writeHead(answer.status, { 'content-type': 'application/json' }).end(answer.body);
  });
  stubUrl = await new Promise<string>((ok) => stub.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(stub.address() as AddressInfo).port}`)));
});
after(() => {
  stub.close();
  w.close();
});

/** Routes beta's signer to the stub until the returned function is called. */
function viaStub(answer: StubAnswer): () => void {
  const signer = w.pinned.providers.beta.signer.toLowerCase();
  const { base_url: saved } = w.vaultDb.prepare('SELECT base_url FROM routes WHERE provider_signer = ?').get(signer) as { base_url: string };
  w.vaultDb.prepare('UPDATE routes SET base_url = ? WHERE provider_signer = ?').run(stubUrl, signer);
  stubAnswer = answer;
  return () => {
    w.vaultDb.prepare('UPDATE routes SET base_url = ? WHERE provider_signer = ?').run(saved, signer);
    stubAnswer = () => 'drop';
  };
}

// ---------------------------------------------------------------------------------------------
// Storage: every row of every table, and the change between two snapshots.

const snapshot = () => w.snapshot();
const change = storeChange;

/** The reservation row a release body makes at time `now`, every column, as the snapshot writes it. */
function reservationRow(body: Record<string, unknown>, now: bigint): string {
  const acceptance = parseSigned('OrderAcceptance', body.acceptance).message;
  const request = parseSigned('ReleaseRequest', body.releaseRequest).message;
  const winner = (body.quotes as unknown[]).map((q) => parseSigned('QuoteEnvelope', q).message).find((q) => digestOf(w.domain, 'QuoteEnvelope', q) === acceptance.selectedQuoteHash)!;
  const releaseRequestHash = digestOf(w.domain, 'ReleaseRequest', request);
  return JSON.stringify({
    order_id: acceptance.orderId,
    acceptance_hash: digestOf(w.domain, 'OrderAcceptance', acceptance),
    release_request_hash: releaseRequestHash,
    provider_signer: winner.providerSigner,
    delivery_id: deliveryIdOf(acceptance.orderId, releaseRequestHash),
    names_json: JSON.stringify(body.requestedFields),
    agreed_fee: acceptance.agreedFee.toString(),
    authorized_at: now.toString(),
    state: 'RESERVED',
    ack_json: null,
    receipt_json: null,
  });
}

/**
 * The exact change a refusal after a reservation makes: the reservation row (when the order had
 * none), one DISPATCHED outbound row per request the transport received, one REFUSED outbound row
 * per resend of /deliver refused at its deadline (the same payload as the order's last /deliver,
 * logged at `now`), and the sqlite_sequence step.
 */
function expectedChange(before: Record<string, string[]>, effect: Effect, body: Record<string, unknown>, sends: Transported[], now: bigint): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (effect.reserves) out['vault.reservations'] = [`+ ${reservationRow(body, now)}`];
  const refused = (effect.refuses ?? []).map((k) => {
    if (k !== 'POST /deliver') throw new Error(`no expected row for a refused ${k}`);
    const last = (before['vault.outbound_requests'] ?? [])
      .map((r) => JSON.parse(r) as { id: string; provider_signer: string; method: string; path: string; body_bytes: string })
      .filter((r) => r.method === 'POST' && r.path === '/deliver')
      .sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)))
      .at(-1)!;
    return { provider_signer: last.provider_signer, method: 'POST', path: '/deliver', body_bytes: last.body_bytes };
  });
  if (sends.length === 0 && refused.length === 0) return out;
  const routes = new Map(
    (w.vaultDb.prepare('SELECT provider_signer, base_url FROM routes').all() as Array<{ provider_signer: string; base_url: string }>).map((r) => [new URL(r.base_url).origin, r.provider_signer]),
  );
  const seqRow = (before['vault.sqlite_sequence'] ?? []).find((r) => JSON.parse(r).name === 'outbound_requests');
  const last = seqRow === undefined ? 0 : Number(JSON.parse(seqRow).seq);
  out['vault.outbound_requests'] = [
    ...sends.map((s, i) => `+ ${JSON.stringify({ id: String(last + 1 + i), provider_signer: routes.get(s.origin), method: s.method, path: s.path, body_bytes: String(s.bodyBytes), sent_at: now.toString(), state: 'DISPATCHED' })}`),
    ...refused.map((r, i) => `+ ${JSON.stringify({ id: String(last + sends.length + 1 + i), ...r, sent_at: now.toString(), state: 'REFUSED' })}`),
  ].sort();
  out['vault.sqlite_sequence'] = [
    `+ ${JSON.stringify({ name: 'outbound_requests', seq: String(last + sends.length + refused.length) })}`,
    ...(seqRow === undefined ? [] : [`- ${seqRow}`]),
  ].sort();
  return out;
}

/**
 * What a row declares: whether it reserves, the requests it sends, and the requests it logs and
 * refuses at their deadline without sending, each as `METHOD /path` with ids as :id.
 */
interface Effect {
  readonly reserves: boolean;
  readonly sends: readonly string[];
  readonly refuses?: readonly string[];
}
const kind = (s: Transported) => `${s.method} ${s.path.replace(/0x[0-9a-f]{64}/, ':id')}`;

const RESERVED_AND_SENT: Effect = { reserves: true, sends: ['POST /deliver'] };
const LOOKED_UP: Effect = { reserves: false, sends: ['GET /deliveries/:id/ack'] };
const LOOKED_UP_AND_SENT: Effect = { reserves: false, sends: ['GET /deliveries/:id/ack', 'POST /deliver'] };
const LOOKED_UP_AND_REFUSED: Effect = { reserves: false, sends: ['GET /deliveries/:id/ack'], refuses: ['POST /deliver'] };

// ---------------------------------------------------------------------------------------------
// Builders

const OTHER = `0x${'77'.repeat(32)}` as Hex;
const V = (path: string) => `${w.urls.vault}${path}`;
const B = (path: string) => `${w.urls.beta}${path}`;
const stranger = generatePrivateKey();

interface Built {
  mandate?: Signed<'Mandate'>;
  winner?: Signed<'QuoteEnvelope'>;
  quotes?: Signed<'QuoteEnvelope'>[];
  acceptance?: Partial<OrderAcceptance>;
  acceptanceKey?: Hex;
  request?: Partial<ReleaseRequest>;
  requestKey?: Hex;
  requestNames?: FieldName[];
  names?: string[];
}

/** The signed parts of a release for `o`, each honest unless `b` changes it. */
function parts(o: Order, b: Built = {}) {
  const mandate = b.mandate ?? o.mandate;
  const winner = b.winner ?? o.qb.quote;
  const quotes = b.quotes ?? [o.qa.quote, winner];
  const acceptance = w.accept(mandate, winner, quotes, b.acceptance ?? {}, b.acceptanceKey);
  const request = w.requestFor(acceptance, b.requestNames ?? ALLOWED, o.qb.opening.quoteFieldsSalt, b.request ?? {}, b.requestKey);
  return { mandate, winner, quotes, acceptance, request };
}

function releaseBody(o: Order, b: Built = {}): Record<string, unknown> {
  const p = parts(o, b);
  return w.releaseBody({ mandate: p.mandate, quotes: p.quotes, acceptance: p.acceptance, request: p.request, names: b.names ?? ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });
}

const forgeBeta = (o: Order, change: Partial<QuoteEnvelope>) => signRecord(w.domain, 'QuoteEnvelope', { ...o.qb.quote.message, ...change }, w.keys.beta);
const toEnd = (t: bigint) => w.clock.advance(t - w.clock.nowSeconds());

/** An order whose mandate, quotes and acceptance are each ten seconds apart. */
async function spacedOrder(): Promise<Order> {
  const { orderId } = w.newOrder();
  w.clock.advance(10n);
  const { mandate, wire } = await w.fetchMandate(orderId);
  const qa = await w.quoteFrom('alpha', wire);
  const qb = await w.quoteFrom('beta', wire);
  w.clock.advance(10n);
  return { orderId, mandate, qa, qb };
}

/** An order whose beta quote lives `ttl` seconds. */
async function orderWithBetaTtl(ttl: number): Promise<Order> {
  const saved = readQuotePolicy<Record<string, unknown>>(w.providerDb.beta)!;
  writeQuotePolicy(w.providerDb.beta, { ...saved, quoteTtlSeconds: ttl });
  try {
    return await w.freshOrder();
  } finally {
    writeQuotePolicy(w.providerDb.beta, saved);
  }
}

/** A signed acknowledgement for a /deliver body, as beta would sign it, with `change` applied. */
function ackFor(body: Record<string, unknown> | undefined, change: Partial<DeliveryAck> = {}, key: Hex = w.keys.beta): string {
  const mandate = parseSigned('Mandate', body!.mandate).message;
  const request = parseSigned('ReleaseRequest', body!.releaseRequest).message;
  const ack: DeliveryAck = {
    orderId: mandate.orderId,
    deliveryId: body!.deliveryId as Hex,
    releaseRequestHash: digestOf(w.domain, 'ReleaseRequest', request),
    releasedFieldsCommit: request.requestedFieldsCommit,
    recordCommitment: mandate.recordCommitment,
    ackedAt: w.clock.nowSeconds(),
    ...change,
  };
  return JSON.stringify(signedToWire('DeliveryAck', signRecord(w.domain, 'DeliveryAck', ack, key)));
}

/** A release that reserved the order and failed to reach the provider: the row is RESERVED. */
async function reservedOrder() {
  const o = await w.freshOrder();
  const body = releaseBody(o);
  const restore = viaStub(() => 'drop');
  try {
    const r = await w.call(V('/release'), 'POST', body);
    assert.equal(r.status, 502, r.text);
  } finally {
    restore();
  }
  return { o, body };
}

/** A /deliver body for `o` released to beta, each part honest unless changed. */
function deliverBody(o: Order, b: Built & { deliveryId?: Hex; fields?: unknown; leaves?: unknown } = {}) {
  const p = parts(o, b);
  const order = readOrder(w.vaultDb, o.orderId)!;
  const names = (b.requestNames ?? ALLOWED) as FieldName[];
  return {
    mandate: signedToWire('Mandate', p.mandate),
    acceptance: signedToWire('OrderAcceptance', p.acceptance),
    releaseRequest: signedToWire('ReleaseRequest', p.request),
    deliveryId: b.deliveryId ?? deliveryIdOf(o.orderId, digestOf(w.domain, 'ReleaseRequest', p.request.message)),
    leaves: b.leaves ?? allLeaves(o.orderId, order.invoice, order.salts),
    fields: b.fields ?? names.map((name) => ({ index: (invoiceFields as readonly string[]).indexOf(name), name, value: order.invoice[name], fieldValueSalt: order.salts[name] })),
  };
}

/** An order released to beta through the real routes, and beta's verification of it. */
async function verifiedOrder() {
  const o = await w.freshOrder();
  const r = await w.call(V('/release'), 'POST', releaseBody(o));
  assert.equal(r.status, 200, r.text);
  const receipt = parseSigned('ReleaseReceipt', JSON.parse(r.text).receipt);
  const v = await w.call(B('/verify'), 'POST', { receipt: signedToWire('ReleaseReceipt', receipt) });
  assert.equal(v.status, 200, v.text);
  const { result, opening } = JSON.parse(v.text) as { result: unknown; opening: { verdictCode: number; resultOutcomeSalt: Hex } };
  return { o, receipt, result, opening, message: parseSigned('VerificationResult', result).message };
}

const resignResult = (message: VerificationResult, change: Partial<VerificationResult>, key: Hex = w.keys.beta) =>
  signedToWire('VerificationResult', signRecord(w.domain, 'VerificationResult', { ...message, ...change }, key));
const resignReceipt = (receipt: Signed<'ReleaseReceipt'>, change: Partial<ReleaseReceipt>, key: Hex = w.keys.release) =>
  signedToWire('ReleaseReceipt', signRecord(w.domain, 'ReleaseReceipt', { ...receipt.message, ...change }, key));

// ---------------------------------------------------------------------------------------------
// The table

interface Req {
  method: 'GET' | 'POST';
  url: string;
  body?: unknown;
  raw?: string;
  cleanup?: (() => void) | undefined;
}
interface Row {
  handler: string;
  name: string;
  status: number;
  body: Record<string, unknown>;
  effect?: Effect;
  setup: () => Promise<Req>;
}

const post = (url: string, body: unknown, cleanup?: () => void): Req => ({ method: 'POST', url, body, cleanup });
const raw = (url: string, text: string): Req => ({ method: 'POST', url, raw: text });
const rel = (body: unknown, cleanup?: () => void) => post(V('/release'), body, cleanup);
const refusal = (status: number, code: string) => ({ status, body: { code } });

const rows: Row[] = [
  // GET /orders/{orderId}/mandate
  { handler: 'GET /orders/{id}/mandate', name: 'unknown order', ...refusal(404, 'UNKNOWN_ORDER'), setup: async () => ({ method: 'GET', url: V(`/orders/${OTHER}/mandate`) }) },

  // GET /orders/{orderId}/status
  { handler: 'GET /orders/{id}/status', name: 'unknown order', ...refusal(404, 'UNKNOWN_ORDER'), setup: async () => ({ method: 'GET', url: V(`/orders/${OTHER}/status`) }) },
  {
    handler: 'GET /orders/{id}/status', name: 'an order with no recorded status', ...refusal(404, 'UNKNOWN_ORDER'),
    setup: async () => ({ method: 'GET', url: V(`/orders/${(await w.freshOrder()).orderId}/status`) }),
  },

  // GET /deliveries/{deliveryId}/ack on the provider
  { handler: 'GET /deliveries/{id}/ack', name: 'unknown delivery', ...refusal(404, 'NO_DELIVERY'), setup: async () => ({ method: 'GET', url: B(`/deliveries/${OTHER}/ack`) }) },

  // POST /release, check parse
  { handler: 'POST /release', name: 'body not JSON', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => raw(V('/release'), 'not json') },
  { handler: 'POST /release', name: 'body a list', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => rel([]) },
  { handler: 'POST /release', name: 'body null', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => rel(null) },
  { handler: 'POST /release', name: 'quotes empty', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => rel({ ...releaseBody(await w.freshOrder()), quotes: [] }) },
  { handler: 'POST /release', name: 'quotes not a list', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => rel({ ...releaseBody(await w.freshOrder()), quotes: {} }) },
  { handler: 'POST /release', name: 'requestedFields not a list', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => rel({ ...releaseBody(await w.freshOrder()), requestedFields: 'vendor_id' }) },
  { handler: 'POST /release', name: 'requestedFields holding a number', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => rel({ ...releaseBody(await w.freshOrder()), requestedFields: ['vendor_id', 7] }) },
  { handler: 'POST /release', name: 'quoteFieldsSalt not bytes32', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => rel({ ...releaseBody(await w.freshOrder()), quoteFieldsSalt: '0x1234' }) },
  { handler: 'POST /release', name: 'quoteFieldsSalt with text before 0x', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); return rel({ ...releaseBody(o), quoteFieldsSalt: `zz${o.qb.opening.quoteFieldsSalt}` }); } },
  { handler: 'POST /release', name: 'quoteFieldsSalt longer than bytes32', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); return rel({ ...releaseBody(o), quoteFieldsSalt: `${o.qb.opening.quoteFieldsSalt}ff` }); } },
  { handler: 'POST /release', name: 'quoteFieldsSalt a number', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => rel({ ...releaseBody(await w.freshOrder()), quoteFieldsSalt: 7 }) },
  { handler: 'POST /release', name: 'mandate not a signed record', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => rel({ ...releaseBody(await w.freshOrder()), mandate: {} }) },
  { handler: 'POST /release', name: 'a quote not a signed record', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const b = releaseBody(await w.freshOrder()); return rel({ ...b, quotes: [(b.quotes as unknown[])[0], {}] }); } },
  { handler: 'POST /release', name: 'acceptance not a signed record', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => rel({ ...releaseBody(await w.freshOrder()), acceptance: {} }) },
  { handler: 'POST /release', name: 'releaseRequest not a signed record', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => rel({ ...releaseBody(await w.freshOrder()), releaseRequest: {} }) },

  // POST /release, check a: signatures
  {
    handler: 'POST /release', name: 'mandate signed by another key', ...refusal(401, 'BAD_SIGNATURE'),
    setup: async () => { const o = await w.freshOrder(); return rel({ ...releaseBody(o), mandate: signedToWire('Mandate', signRecord(w.domain, 'Mandate', o.mandate.message, stranger)) }); },
  },
  { handler: 'POST /release', name: 'acceptance signed by another key', ...refusal(401, 'BAD_SIGNATURE'), setup: async () => rel(releaseBody(await w.freshOrder(), { acceptanceKey: stranger })) },
  { handler: 'POST /release', name: 'release request signed by another key', ...refusal(401, 'BAD_SIGNATURE'), setup: async () => rel(releaseBody(await w.freshOrder(), { requestKey: stranger })) },
  {
    handler: 'POST /release', name: 'winning quote signed by a key other than its signer', ...refusal(401, 'BAD_SIGNATURE'),
    setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { winner: signRecord(w.domain, 'QuoteEnvelope', o.qb.quote.message, stranger) })); },
  },
  {
    handler: 'POST /release', name: 'losing quote signed by a key other than its signer', ...refusal(401, 'BAD_SIGNATURE'),
    setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { quotes: [signRecord(w.domain, 'QuoteEnvelope', o.qa.quote.message, stranger), o.qb.quote] })); },
  },

  // POST /release, check b: the stored mandate
  {
    handler: 'POST /release', name: 'a bank-signed mandate that is not the stored one', ...refusal(403, 'UNKNOWN_MANDATE'),
    setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { mandate: w.signMandate({ ...o.mandate.message, maxFee: o.mandate.message.maxFee + 1n }) })); },
  },
  {
    handler: 'POST /release', name: 'a bank-signed mandate for an unknown order', ...refusal(403, 'UNKNOWN_MANDATE'),
    setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { mandate: w.signMandate({ ...o.mandate.message, orderId: OTHER }) })); },
  },

  // POST /release, check c: bindings
  { handler: 'POST /release', name: 'acceptance selects no submitted quote', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => rel(releaseBody(await w.freshOrder(), { acceptance: { selectedQuoteHash: OTHER } })) },
  { handler: 'POST /release', name: 'winning quote for another order', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { winner: forgeBeta(o, { orderId: OTHER }) })); } },
  { handler: 'POST /release', name: 'winning quote for another mandate', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { winner: forgeBeta(o, { mandateHash: OTHER }) })); } },
  {
    handler: 'POST /release', name: 'losing quote for another order', ...refusal(403, 'BINDING_MISMATCH'),
    setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { quotes: [signRecord(w.domain, 'QuoteEnvelope', { ...o.qa.quote.message, orderId: OTHER }, w.keys.alpha), o.qb.quote] })); },
  },
  {
    handler: 'POST /release', name: 'losing quote for another mandate', ...refusal(403, 'BINDING_MISMATCH'),
    setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { quotes: [signRecord(w.domain, 'QuoteEnvelope', { ...o.qa.quote.message, mandateHash: OTHER }, w.keys.alpha), o.qb.quote] })); },
  },
  { handler: 'POST /release', name: 'acceptance for another order', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { acceptance: { orderId: OTHER }, request: { orderId: o.orderId } })); } },
  { handler: 'POST /release', name: 'release request for another order', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => rel(releaseBody(await w.freshOrder(), { request: { orderId: OTHER } })) },
  { handler: 'POST /release', name: 'acceptance naming another mandate', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => rel(releaseBody(await w.freshOrder(), { acceptance: { mandateHash: OTHER } })) },
  { handler: 'POST /release', name: 'release request naming another acceptance', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => rel(releaseBody(await w.freshOrder(), { request: { acceptanceHash: OTHER } })) },

  // POST /release, check d: field names
  { handler: 'POST /release', name: 'a requested name that is no field', ...refusal(403, 'OPENING_MISMATCH'), setup: async () => rel(releaseBody(await w.freshOrder(), { names: ['vendor_id', 'no_such_field'] })) },
  { handler: 'POST /release', name: 'requested names that do not open the signed commitment', ...refusal(403, 'OPENING_MISMATCH'), setup: async () => rel(releaseBody(await w.freshOrder(), { names: ['vendor_id'] })) },
  {
    handler: 'POST /release', name: 'a request signed over a commitment that includes a name that is no field', ...refusal(403, 'OPENING_MISMATCH'),
    setup: async () => rel(releaseBody(await w.freshOrder(), { requestNames: ['vendor_id', 'no_such_field'] as unknown as FieldName[], names: ['vendor_id', 'no_such_field'] })),
  },
  {
    handler: 'POST /release', name: 'a winning quote over another set of the same size', ...refusal(403, 'FIELD_SET_MISMATCH'),
    setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { winner: forgeBeta(o, { requiredFieldsCommit: commitFieldSet(o.qb.opening.quoteFieldsSalt, ['vendor_id', 'vendor_name']) }) })); },
  },
  {
    handler: 'POST /release', name: 'a requested field the order does not permit', ...refusal(403, 'FIELD_NOT_PERMITTED'),
    setup: async () => rel(releaseBody(await w.freshOrder(), { requestNames: ['vendor_id', 'vendor_name'], names: ['vendor_id', 'vendor_name'] })),
  },
  {
    handler: 'POST /release', name: 'a permitted field set that is not the quote\'s', ...refusal(403, 'FIELD_SET_MISMATCH'),
    setup: async () => rel(releaseBody(await w.freshOrder(), { requestNames: ['vendor_id'], names: ['vendor_id'] })),
  },
  { handler: 'POST /release', name: 'the quote\'s field set with another field count', ...refusal(403, 'FIELD_SET_MISMATCH'), setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { winner: forgeBeta(o, { requiredFieldCount: 3 }) })); } },

  // POST /release, check e: fee and recipient
  { handler: 'POST /release', name: 'agreed fee not the quote fee', ...refusal(403, 'FEE_MISMATCH'), setup: async () => rel(releaseBody(await w.freshOrder(), { acceptance: { agreedFee: 1n } })) },
  { handler: 'POST /release', name: 'quote fee above the mandate maximum', ...refusal(403, 'FEE_MISMATCH'), setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { winner: forgeBeta(o, { fee: o.mandate.message.maxFee + 1n }) })); } },
  { handler: 'POST /release', name: 'acceptance paying another address', ...refusal(403, 'RECIPIENT_MISMATCH'), setup: async () => rel(releaseBody(await w.freshOrder(), { acceptance: { payoutRecipient: w.pinned.providers.alpha.payout } })) },
  { handler: 'POST /release', name: 'quote and acceptance paying another address', ...refusal(403, 'RECIPIENT_MISMATCH'), setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { winner: forgeBeta(o, { payoutRecipient: w.pinned.providers.alpha.payout }) })); } },
  {
    handler: 'POST /release', name: 'a winning quote from a signer that is not a pinned provider', ...refusal(403, 'BINDING_MISMATCH'),
    setup: async () => { const o = await w.freshOrder(); return rel(releaseBody(o, { winner: signRecord(w.domain, 'QuoteEnvelope', { ...o.qb.quote.message, providerSigner: privateKeyToAddress(stranger) }, stranger) })); },
  },

  // POST /release, check f: signed times
  { handler: 'POST /release', name: 'quote dated before the mandate', ...refusal(403, 'TIMESTAMP_ORDER'), setup: async () => { const o = await spacedOrder(); return rel(releaseBody(o, { winner: forgeBeta(o, { quotedAt: o.mandate.message.issuedAt - 1n }) })); } },
  { handler: 'POST /release', name: 'acceptance dated before the quote', ...refusal(403, 'TIMESTAMP_ORDER'), setup: async () => { const o = await spacedOrder(); return rel(releaseBody(o, { acceptance: { acceptedAt: o.qb.quote.message.quotedAt - 1n } })); } },
  { handler: 'POST /release', name: 'release request dated before the acceptance', ...refusal(403, 'TIMESTAMP_ORDER'), setup: async () => { const o = await spacedOrder(); return rel(releaseBody(o, { request: { requestedAt: w.clock.nowSeconds() - 1n } })); } },
  {
    handler: 'POST /release', name: 'acceptance dated after the quote expiry', ...refusal(403, 'QUOTE_EXPIRED'),
    setup: async () => { const o = await w.freshOrder(); const late = o.qb.quote.message.quoteExpiry + 1n; return rel(releaseBody(o, { acceptance: { acceptedAt: late }, request: { requestedAt: late } })); },
  },

  // POST /release, reservation
  { handler: 'POST /release', name: 'reservation after the quote expiry', ...refusal(403, 'QUOTE_EXPIRED'), setup: async () => { const o = await w.freshOrder(); const b = releaseBody(o); toEnd(o.qb.quote.message.quoteExpiry + 1n); return rel(b); } },
  { handler: 'POST /release', name: 'reservation after the mandate expiry', ...refusal(403, 'MANDATE_EXPIRED'), setup: async () => { const o = await orderWithBetaTtl(7200); const b = releaseBody(o); toEnd(o.mandate.message.expiry + 1n); return rel(b); } },
  { handler: 'POST /release', name: 'release request dated after the service clock', ...refusal(403, 'TIMESTAMP_ORDER'), setup: async () => rel(releaseBody(await w.freshOrder(), { request: { requestedAt: w.clock.nowSeconds() + 5n } })) },
  {
    handler: 'POST /release', name: 'another release request for a reserved order', status: 409, body: { code: 'ORDER_RESERVED' },
    setup: async () => {
      const o = await w.freshOrder();
      const first = await w.call(V('/release'), 'POST', releaseBody(o));
      assert.equal(first.status, 200, first.text);
      w.clock.advance(1n);
      return rel(releaseBody(o));
    },
  },

  // POST /release, after the reservation: the provider's answer to /deliver
  { handler: 'POST /release', name: 'provider unreachable', ...refusal(502, 'PROVIDER_UNREACHABLE'), effect: RESERVED_AND_SENT, setup: async () => rel(releaseBody(await w.freshOrder()), viaStub(() => 'drop')) },
  {
    handler: 'POST /release', name: 'provider refuses', status: 502, body: { code: 'PROVIDER_REFUSED', providerStatus: 403 }, effect: RESERVED_AND_SENT,
    setup: async () => rel(releaseBody(await w.freshOrder()), viaStub(() => ({ status: 403, body: '{"code":"NOT_OUR_QUOTE"}' }))),
  },
  { handler: 'POST /release', name: 'acknowledgement not JSON', ...refusal(502, 'BAD_ACK'), effect: RESERVED_AND_SENT, setup: async () => rel(releaseBody(await w.freshOrder()), viaStub(() => ({ status: 200, body: 'not json' }))) },
  { handler: 'POST /release', name: 'acknowledgement not a signed record', ...refusal(502, 'BAD_ACK'), effect: RESERVED_AND_SENT, setup: async () => rel(releaseBody(await w.freshOrder()), viaStub(() => ({ status: 200, body: '{}' }))) },
  ...(
    [
      ['signed by another key', {}, stranger],
      ['for another order', { orderId: OTHER }],
      ['for another delivery', { deliveryId: OTHER }],
      ['for another release request', { releaseRequestHash: OTHER }],
      ['for another field set', { releasedFieldsCommit: OTHER }],
      ['for another record', { recordCommitment: OTHER }],
    ] as Array<[string, Partial<DeliveryAck>, Hex?]>
  ).map(([name, ch, key]): Row => ({
    handler: 'POST /release', name: `acknowledgement ${name}`, ...refusal(502, 'BAD_ACK'), effect: RESERVED_AND_SENT,
    setup: async () => rel(releaseBody(await w.freshOrder()), viaStub((_m, _p, body) => ({ status: 200, body: ackFor(body, ch, key) }))),
  })),
  {
    handler: 'POST /release', name: 'acknowledgement dated before the authorization', ...refusal(502, 'BAD_ACK'), effect: RESERVED_AND_SENT,
    setup: async () => rel(releaseBody(await w.freshOrder()), viaStub((_m, _p, body) => ({ status: 200, body: ackFor(body, { ackedAt: w.clock.nowSeconds() - 1n }) }))),
  },

  // POST /release, an identical retry of a RESERVED order: the acknowledgement lookup
  { handler: 'POST /release', name: 'retry: lookup unreachable', ...refusal(503, 'ACK_LOOKUP_FAILED'), effect: LOOKED_UP, setup: async () => { const { body } = await reservedOrder(); return rel(body, viaStub(() => 'drop')); } },
  { handler: 'POST /release', name: 'retry: lookup answers 500', ...refusal(503, 'ACK_LOOKUP_FAILED'), effect: LOOKED_UP, setup: async () => { const { body } = await reservedOrder(); return rel(body, viaStub(() => ({ status: 500, body: '{}' }))); } },
  {
    handler: 'POST /release', name: 'retry: lookup answers 404 with another code', ...refusal(503, 'ACK_LOOKUP_FAILED'), effect: LOOKED_UP,
    setup: async () => { const { body } = await reservedOrder(); return rel(body, viaStub(() => ({ status: 404, body: '{"code":"NOT_FOUND"}' }))); },
  },
  { handler: 'POST /release', name: 'retry: lookup answers 404 not JSON', ...refusal(503, 'ACK_LOOKUP_FAILED'), effect: LOOKED_UP, setup: async () => { const { body } = await reservedOrder(); return rel(body, viaStub(() => ({ status: 404, body: 'gone' }))); } },
  { handler: 'POST /release', name: 'retry: lookup answers 200 with a bad acknowledgement', ...refusal(502, 'BAD_ACK'), effect: LOOKED_UP, setup: async () => { const { body } = await reservedOrder(); return rel(body, viaStub(() => ({ status: 200, body: '{}' }))); } },
  {
    handler: 'POST /release', name: 'retry: no delivery, resend unreachable', ...refusal(502, 'PROVIDER_UNREACHABLE'), effect: LOOKED_UP_AND_SENT,
    setup: async () => { const { body } = await reservedOrder(); return rel(body, viaStub((m) => (m === 'GET' ? { status: 404, body: '{"code":"NO_DELIVERY"}' } : 'drop'))); },
  },
  {
    handler: 'POST /release', name: 'retry: no delivery, mandate expired before the resend', ...refusal(403, 'MANDATE_EXPIRED'), effect: LOOKED_UP_AND_REFUSED,
    setup: async () => {
      const { o, body } = await reservedOrder();
      toEnd(o.mandate.message.expiry + 1n);
      return rel(body, viaStub((m) => (m === 'GET' ? { status: 404, body: '{"code":"NO_DELIVERY"}' } : { status: 500, body: '{}' })));
    },
  },

  // POST /orders/{orderId}/result
  { handler: 'POST /orders/{id}/result', name: 'body not JSON', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => raw(V(`/orders/${OTHER}/result`), 'not json') },
  { handler: 'POST /orders/{id}/result', name: 'result not a signed record', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: {}, opening: v.opening }); } },
  { handler: 'POST /orders/{id}/result', name: 'verdict code outside MATCH and MISMATCH', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: v.result, opening: { ...v.opening, verdictCode: 3 } }); } },
  { handler: 'POST /orders/{id}/result', name: 'verdict code as a string', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: v.result, opening: { ...v.opening, verdictCode: String(MATCH) } }); } },
  { handler: 'POST /orders/{id}/result', name: 'opening missing', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: v.result }); } },
  { handler: 'POST /orders/{id}/result', name: 'outcome salt not bytes32', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: v.result, opening: { ...v.opening, resultOutcomeSalt: '0x12' } }); } },
  { handler: 'POST /orders/{id}/result', name: 'outcome salt a number', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: v.result, opening: { ...v.opening, resultOutcomeSalt: 7 } }); } },
  { handler: 'POST /orders/{id}/result', name: 'outcome salt with text before 0x', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: v.result, opening: { ...v.opening, resultOutcomeSalt: `zz${v.opening.resultOutcomeSalt}` } }); } },
  { handler: 'POST /orders/{id}/result', name: 'outcome salt longer than bytes32', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: v.result, opening: { ...v.opening, resultOutcomeSalt: `${v.opening.resultOutcomeSalt}ff` } }); } },
  {
    handler: 'POST /orders/{id}/result', name: 'a delivered order whose provider route was removed', ...refusal(403, 'RECIPIENT_MISMATCH'),
    setup: async () => {
      const v = await verifiedOrder();
      const signer = w.pinned.providers.beta.signer.toLowerCase();
      const saved = w.vaultDb.prepare('SELECT * FROM routes WHERE provider_signer = ?').get(signer) as { provider_signer: string; base_url: string; payout_address: string };
      w.vaultDb.prepare('DELETE FROM routes WHERE provider_signer = ?').run(signer);
      return post(V(`/orders/${v.o.orderId}/result`), { result: v.result, opening: v.opening }, () =>
        w.vaultDb.prepare('INSERT INTO routes (provider_signer, base_url, payout_address) VALUES (?, ?, ?)').run(saved.provider_signer, saved.base_url, saved.payout_address),
      );
    },
  },
  { handler: 'POST /orders/{id}/result', name: 'unknown order', ...refusal(404, 'NO_RECEIPT'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${OTHER}/result`), { result: v.result, opening: v.opening }); } },
  {
    handler: 'POST /orders/{id}/result', name: 'an order reserved but not delivered', ...refusal(404, 'NO_RECEIPT'),
    setup: async () => { const v = await verifiedOrder(); const { o } = await reservedOrder(); return post(V(`/orders/${o.orderId}/result`), { result: v.result, opening: v.opening }); },
  },
  { handler: 'POST /orders/{id}/result', name: 'result signed by another key', ...refusal(401, 'BAD_SIGNATURE'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: resignResult(v.message, {}, stranger), opening: v.opening }); } },
  { handler: 'POST /orders/{id}/result', name: 'result for another order', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: resignResult(v.message, { orderId: OTHER }), opening: v.opening }); } },
  { handler: 'POST /orders/{id}/result', name: 'result for another receipt', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: resignResult(v.message, { releaseReceiptHash: OTHER }), opening: v.opening }); } },
  {
    handler: 'POST /orders/{id}/result', name: 'opening for the other verdict', ...refusal(403, 'OPENING_MISMATCH'),
    setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: v.result, opening: { ...v.opening, verdictCode: v.opening.verdictCode === MATCH ? MISMATCH : MATCH } }); },
  },
  { handler: 'POST /orders/{id}/result', name: 'opening with another salt', ...refusal(403, 'OPENING_MISMATCH'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: v.result, opening: { ...v.opening, resultOutcomeSalt: OTHER } }); } },
  { handler: 'POST /orders/{id}/result', name: 'check not completed', ...refusal(403, 'CHECK_INCOMPLETE'), setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: resignResult(v.message, { checkCompleted: false }), opening: v.opening }); } },
  {
    handler: 'POST /orders/{id}/result', name: 'result paying another address', ...refusal(403, 'RECIPIENT_MISMATCH'),
    setup: async () => { const v = await verifiedOrder(); return post(V(`/orders/${v.o.orderId}/result`), { result: resignResult(v.message, { payoutRecipient: w.pinned.providers.alpha.payout }), opening: v.opening }); },
  },

  // POST /quote on the provider
  { handler: 'POST /quote', name: 'body not JSON', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => raw(B('/quote'), 'not json') },
  { handler: 'POST /quote', name: 'body a list', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => post(B('/quote'), []) },
  { handler: 'POST /quote', name: 'mandate missing', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => post(B('/quote'), {}) },
  {
    handler: 'POST /quote', name: 'mandate signed by another key', ...refusal(401, 'BAD_SIGNATURE'),
    setup: async () => { const o = await w.freshOrder(); return post(B('/quote'), { mandate: signedToWire('Mandate', signRecord(w.domain, 'Mandate', o.mandate.message, stranger)) }); },
  },
  {
    handler: 'POST /quote', name: 'a mandate issued after the provider\'s clock', ...refusal(403, 'TIMESTAMP_ORDER'),
    setup: async () => { const o = await w.freshOrder(); return post(B('/quote'), { mandate: signedToWire('Mandate', w.signMandate({ ...o.mandate.message, issuedAt: w.clock.nowSeconds() + 1n })) }); },
  },
  {
    handler: 'POST /quote', name: 'no quote policy stored', ...refusal(503, 'NO_QUOTE_POLICY'),
    setup: async () => {
      const o = await w.freshOrder();
      const saved = readQuotePolicy(w.providerDb.beta);
      w.providerDb.beta.exec('DELETE FROM quote_policy');
      return post(B('/quote'), { mandate: signedToWire('Mandate', o.mandate) }, () => writeQuotePolicy(w.providerDb.beta, saved));
    },
  },
  ...(
    [
      ['a fee above uint256', { fee: ((1n << 256n) + 1n).toString() }],
      ['a TTL of zero', { quoteTtlSeconds: 0 }],
      ['required fields without the check inputs', { requiredFields: ['vendor_id', 'vendor_name'] }],
    ] as Array<[string, Record<string, unknown>]>
  ).map(([name, ch]): Row => ({
    // writeQuotePolicy refuses such a policy, so it is written into the store by hand; the store's
    // reader refuses it, and the route answers the fixed stored-record code.
    handler: 'POST /quote', name: `stored policy with ${name}`, ...refusal(500, 'STORE_RECORD_INVALID'),
    setup: async () => {
      const o = await w.freshOrder();
      const saved = readQuotePolicy<Record<string, unknown>>(w.providerDb.beta)!;
      assert.throws(() => writeQuotePolicy(w.providerDb.beta, { ...saved, ...ch }));
      w.providerDb.beta.prepare('UPDATE quote_policy SET policy_json = ? WHERE id = 1').run(JSON.stringify({ ...saved, ...ch }));
      return post(B('/quote'), { mandate: signedToWire('Mandate', o.mandate) }, () => writeQuotePolicy(w.providerDb.beta, saved));
    },
  })),

  // POST /deliver on the provider
  { handler: 'POST /deliver', name: 'body not JSON', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => raw(B('/deliver'), 'not json') },
  { handler: 'POST /deliver', name: 'deliveryId not bytes32', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => post(B('/deliver'), deliverBody(await w.freshOrder(), { deliveryId: '0x12' })) },
  { handler: 'POST /deliver', name: 'deliveryId with text before 0x', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); return post(B('/deliver'), { ...b, deliveryId: `zz${b.deliveryId}` }); } },
  { handler: 'POST /deliver', name: 'deliveryId longer than bytes32', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); return post(B('/deliver'), { ...b, deliveryId: `${b.deliveryId}ff` }); } },
  { handler: 'POST /deliver', name: 'a leaf with text before 0x', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); const l = b.leaves as Hex[]; return post(B('/deliver'), { ...b, leaves: [`zz${l[0]}`, ...l.slice(1)] }); } },
  { handler: 'POST /deliver', name: 'a leaf longer than bytes32', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); const l = b.leaves as Hex[]; return post(B('/deliver'), { ...b, leaves: [`${l[0]}ff`, ...l.slice(1)] }); } },
  { handler: 'POST /deliver', name: 'a field salt with text before 0x', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); const f = b.fields as Array<Record<string, unknown>>; return post(B('/deliver'), { ...b, fields: [{ ...f[0], fieldValueSalt: `zz${String(f[0]!.fieldValueSalt)}` }, f[1]] }); } },
  { handler: 'POST /deliver', name: 'a field salt longer than bytes32', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); const f = b.fields as Array<Record<string, unknown>>; return post(B('/deliver'), { ...b, fields: [{ ...f[0], fieldValueSalt: `${String(f[0]!.fieldValueSalt)}ff` }, f[1]] }); } },
  { handler: 'POST /deliver', name: 'eight leaves', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); return post(B('/deliver'), { ...b, leaves: (b.leaves as Hex[]).slice(1) }); } },
  { handler: 'POST /deliver', name: 'a leaf not bytes32', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); return post(B('/deliver'), { ...b, leaves: ['0x12', ...(b.leaves as Hex[]).slice(1)] }); } },
  { handler: 'POST /deliver', name: 'fields empty', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => post(B('/deliver'), deliverBody(await w.freshOrder(), { fields: [] })) },
  { handler: 'POST /deliver', name: 'a field with no such name', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); return post(B('/deliver'), { ...b, fields: [{ ...(b.fields as object[])[0], name: 'no_such_field' }] }); } },
  { handler: 'POST /deliver', name: 'a field index not a number', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); return post(B('/deliver'), { ...b, fields: [{ ...(b.fields as object[])[0], index: '7' }] }); } },
  { handler: 'POST /deliver', name: 'a field salt not bytes32', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); return post(B('/deliver'), { ...b, fields: [{ ...(b.fields as object[])[0], fieldValueSalt: '0x12' }] }); } },
  { handler: 'POST /deliver', name: 'a field value a number', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); return post(B('/deliver'), { ...b, fields: [{ ...(b.fields as object[])[0], value: 7 }] }); } },
  { handler: 'POST /deliver', name: 'mandate not a signed record', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => post(B('/deliver'), { ...deliverBody(await w.freshOrder()), mandate: {} }) },
  {
    handler: 'POST /deliver', name: 'mandate signed by another key', ...refusal(401, 'BAD_SIGNATURE'),
    setup: async () => { const o = await w.freshOrder(); return post(B('/deliver'), { ...deliverBody(o), mandate: signedToWire('Mandate', signRecord(w.domain, 'Mandate', o.mandate.message, stranger)) }); },
  },
  { handler: 'POST /deliver', name: 'acceptance signed by another key', ...refusal(401, 'BAD_SIGNATURE'), setup: async () => post(B('/deliver'), deliverBody(await w.freshOrder(), { acceptanceKey: stranger })) },
  { handler: 'POST /deliver', name: 'release request signed by another key', ...refusal(401, 'BAD_SIGNATURE'), setup: async () => post(B('/deliver'), deliverBody(await w.freshOrder(), { requestKey: stranger })) },
  { handler: 'POST /deliver', name: 'acceptance for another order', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => { const o = await w.freshOrder(); return post(B('/deliver'), deliverBody(o, { acceptance: { orderId: OTHER }, request: { orderId: o.orderId } })); } },
  { handler: 'POST /deliver', name: 'release request for another order', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => post(B('/deliver'), deliverBody(await w.freshOrder(), { request: { orderId: OTHER } })) },
  { handler: 'POST /deliver', name: 'acceptance naming another mandate', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => post(B('/deliver'), deliverBody(await w.freshOrder(), { acceptance: { mandateHash: OTHER } })) },
  { handler: 'POST /deliver', name: 'release request naming another acceptance', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => post(B('/deliver'), deliverBody(await w.freshOrder(), { request: { acceptanceHash: OTHER } })) },
  { handler: 'POST /deliver', name: 'deliveryId for another request', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => post(B('/deliver'), deliverBody(await w.freshOrder(), { deliveryId: OTHER })) },
  { handler: 'POST /deliver', name: 'acceptance selecting another provider\'s quote', ...refusal(403, 'NOT_OUR_QUOTE'), setup: async () => { const o = await w.freshOrder(); return post(B('/deliver'), deliverBody(o, { winner: o.qa.quote })); } },
  {
    handler: 'POST /deliver', name: 'acceptance selecting this provider\'s quote for another order', ...refusal(403, 'NOT_OUR_QUOTE'),
    setup: async () => { const o = await w.freshOrder(); const other = await w.freshOrder(); return post(B('/deliver'), deliverBody(o, { winner: other.qb.quote })); },
  },
  {
    handler: 'POST /deliver', name: 'a second bank-signed mandate for the same order, which this provider\'s quote does not name', ...refusal(403, 'BINDING_MISMATCH'),
    setup: async () => { const o = await w.freshOrder(); const second = w.signMandate({ ...o.mandate.message, maxFee: o.mandate.message.maxFee + 1n }); return post(B('/deliver'), deliverBody(o, { mandate: second })); },
  },
  { handler: 'POST /deliver', name: 'an acceptance agreeing a fee other than the quote\'s', ...refusal(403, 'FEE_MISMATCH'), setup: async () => { const o = await w.freshOrder(); return post(B('/deliver'), deliverBody(o, { acceptance: { agreedFee: o.qb.quote.message.fee - 1n } })); } },
  { handler: 'POST /deliver', name: 'an acceptance paying another address', ...refusal(403, 'RECIPIENT_MISMATCH'), setup: async () => post(B('/deliver'), deliverBody(await w.freshOrder(), { acceptance: { payoutRecipient: '0x0000000000000000000000000000000000000009' } })) },
  { handler: 'POST /deliver', name: 'an acceptance dated before the quote', ...refusal(403, 'TIMESTAMP_ORDER'), setup: async () => { const o = await w.freshOrder(); return post(B('/deliver'), deliverBody(o, { acceptance: { acceptedAt: o.qb.quote.message.quotedAt - 1n } })); } },
  { handler: 'POST /deliver', name: 'a release request dated before the acceptance', ...refusal(403, 'TIMESTAMP_ORDER'), setup: async () => { const o = await w.freshOrder(); const t = w.clock.nowSeconds(); return post(B('/deliver'), deliverBody(o, { acceptance: { acceptedAt: t }, request: { requestedAt: t - 1n } })); } },
  { handler: 'POST /deliver', name: 'an acceptance dated after the quote expired', ...refusal(403, 'QUOTE_EXPIRED'), setup: async () => { const o = await w.freshOrder(); const t = o.qb.quote.message.quoteExpiry + 1n; return post(B('/deliver'), deliverBody(o, { acceptance: { acceptedAt: t }, request: { requestedAt: t } })); } },
  { handler: 'POST /deliver', name: 'a field index with no field', ...refusal(403, 'LEAF_MISMATCH'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); const f = b.fields as Array<Record<string, unknown>>; return post(B('/deliver'), { ...b, fields: [{ ...f[0], index: 99 }, f[1]] }); } },
  { handler: 'POST /deliver', name: 'a field name not at its index', ...refusal(403, 'LEAF_MISMATCH'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); const f = b.fields as Array<Record<string, unknown>>; return post(B('/deliver'), { ...b, fields: [{ ...f[0], name: f[1]!.name }, f[1]] }); } },
  { handler: 'POST /deliver', name: 'a field value that does not reproduce its leaf', ...refusal(403, 'LEAF_MISMATCH'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); const f = b.fields as Array<Record<string, unknown>>; return post(B('/deliver'), { ...b, fields: [{ ...f[0], value: 'other' }, f[1]] }); } },
  { handler: 'POST /deliver', name: 'a field salt that does not reproduce its leaf', ...refusal(403, 'LEAF_MISMATCH'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); const f = b.fields as Array<Record<string, unknown>>; return post(B('/deliver'), { ...b, fields: [{ ...f[0], fieldValueSalt: OTHER }, f[1]] }); } },
  { handler: 'POST /deliver', name: 'an unreleased leaf changed', ...refusal(403, 'ROOT_MISMATCH'), setup: async () => { const o = await w.freshOrder(); const b = deliverBody(o); return post(B('/deliver'), { ...b, leaves: [OTHER, ...(b.leaves as Hex[]).slice(1)] }); } },
  { handler: 'POST /deliver', name: 'released names that are not the quote\'s field set', ...refusal(403, 'FIELD_SET_MISMATCH'), setup: async () => post(B('/deliver'), deliverBody(await w.freshOrder(), { requestNames: ['vendor_id'] })) },
  { handler: 'POST /deliver', name: 'released names that open the signed request but not the quote, with the same count', ...refusal(403, 'FIELD_SET_MISMATCH'), setup: async () => post(B('/deliver'), deliverBody(await w.freshOrder(), { requestNames: ['vendor_id', 'vendor_name'] })) },
  { handler: 'POST /deliver', name: 'a release request whose commitment is not the released names', ...refusal(403, 'FIELD_SET_MISMATCH'), setup: async () => post(B('/deliver'), deliverBody(await w.freshOrder(), { request: { requestedFieldsCommit: OTHER } })) },
  {
    handler: 'POST /deliver', name: 'a released field repeated', ...refusal(403, 'FIELD_SET_MISMATCH'),
    setup: async () => {
      const o = await w.freshOrder();
      const b = deliverBody(o);
      const f = b.fields as Array<Record<string, unknown>>;
      return post(B('/deliver'), { ...b, fields: [f[0], f[1], f[1]] });
    },
  },

  // POST /verify on the provider
  { handler: 'POST /verify', name: 'body not JSON', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => raw(B('/verify'), 'not json') },
  { handler: 'POST /verify', name: 'body a list', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => post(B('/verify'), []) },
  { handler: 'POST /verify', name: 'receipt missing', ...refusal(400, 'MALFORMED_REQUEST'), setup: async () => post(B('/verify'), {}) },
  { handler: 'POST /verify', name: 'receipt signed by another key', ...refusal(401, 'BAD_SIGNATURE'), setup: async () => { const v = await verifiedOrder(); return post(B('/verify'), { receipt: resignReceipt(v.receipt, {}, stranger) }); } },
  { handler: 'POST /verify', name: 'receipt for an unknown delivery', ...refusal(404, 'NO_DELIVERY'), setup: async () => { const v = await verifiedOrder(); return post(B('/verify'), { receipt: resignReceipt(v.receipt, { deliveryId: OTHER }) }); } },
  ...(
    [
      ['another acknowledgement', { deliveryAckHash: OTHER }],
      ['another order', { orderId: OTHER }],
      ['another field set', { releasedFieldsCommit: OTHER }],
    ] as Array<[string, Partial<ReleaseReceipt>]>
  ).map(([name, ch]): Row => ({
    handler: 'POST /verify', name: `receipt for ${name}`, ...refusal(403, 'BINDING_MISMATCH'),
    setup: async () => { const v = await verifiedOrder(); return post(B('/verify'), { receipt: resignReceipt(v.receipt, ch) }); },
  })),
  { handler: 'POST /verify', name: 'receipt for another release request', ...refusal(403, 'BINDING_MISMATCH'), setup: async () => { const v = await verifiedOrder(); return post(B('/verify'), { receipt: resignReceipt(v.receipt, { releaseRequestHash: OTHER }) }); } },
  { handler: 'POST /verify', name: 'receipt authorized after the acknowledgement', ...refusal(403, 'TIMESTAMP_ORDER'), setup: async () => { const v = await verifiedOrder(); return post(B('/verify'), { receipt: resignReceipt(v.receipt, { authorizedAt: v.receipt.message.releasedAt + 1n, releasedAt: v.receipt.message.releasedAt + 1n }) }); } },
  { handler: 'POST /verify', name: 'receipt released before the acknowledgement', ...refusal(403, 'TIMESTAMP_ORDER'), setup: async () => { const v = await verifiedOrder(); return post(B('/verify'), { receipt: resignReceipt(v.receipt, { authorizedAt: v.receipt.message.authorizedAt - 2n, releasedAt: v.receipt.message.authorizedAt - 1n }) }); } },
  ...(['vendor_id', 'payee_account_ref'] as const).map((dropped): Row => ({
    handler: 'POST /verify', name: `a stored delivery without ${dropped}`, ...refusal(422, 'CHECK_FIELDS_MISSING'),
    setup: async () => {
      const o = await w.freshOrder();
      const r = await w.call(V('/release'), 'POST', releaseBody(o));
      assert.equal(r.status, 200, r.text);
      const receipt = parseSigned('ReleaseReceipt', JSON.parse(r.text).receipt);
      const db = w.providerDb.beta;
      const { fields_json: saved } = db.prepare('SELECT fields_json FROM deliveries WHERE delivery_id = ?').get(receipt.message.deliveryId) as { fields_json: string };
      const stored = JSON.parse(saved) as { quoteHash: string; fields: Array<{ name: string }> };
      db.prepare('UPDATE deliveries SET fields_json = ? WHERE delivery_id = ?').run(JSON.stringify({ ...stored, fields: stored.fields.filter((f) => f.name !== dropped) }), receipt.message.deliveryId);
      return post(B('/verify'), { receipt: signedToWire('ReleaseReceipt', receipt) }, () => db.prepare('UPDATE deliveries SET fields_json = ? WHERE delivery_id = ?').run(saved, receipt.message.deliveryId));
    },
  })),
  {
    handler: 'POST /verify', name: 'a stored delivery whose quote is gone', ...refusal(500, 'QUOTE_MISSING'),
    setup: async () => {
      const o = await w.freshOrder();
      const r = await w.call(V('/release'), 'POST', releaseBody(o));
      assert.equal(r.status, 200, r.text);
      const receipt = parseSigned('ReleaseReceipt', JSON.parse(r.text).receipt);
      const db = w.providerDb.beta;
      const quoteHash = digestOf(w.domain, 'QuoteEnvelope', o.qb.quote.message);
      const saved = db.prepare('SELECT * FROM quotes WHERE quote_hash = ?').get(quoteHash) as { quote_hash: string; order_id: string; quote_json: string; opening_json: string };
      db.prepare('DELETE FROM quotes WHERE quote_hash = ?').run(quoteHash);
      return post(B('/verify'), { receipt: signedToWire('ReleaseReceipt', receipt) }, () =>
        db.prepare('INSERT INTO quotes (quote_hash, order_id, quote_json, opening_json) VALUES (?, ?, ?, ?)').run(saved.quote_hash, saved.order_id, saved.quote_json, saved.opening_json),
      );
    },
  },
];

async function send(req: Req): Promise<{ status: number; text: string; type: string | null }> {
  const init: RequestInit = { method: req.method };
  if (req.raw !== undefined || req.body !== undefined) {
    init.body = req.raw ?? JSON.stringify(req.body);
    init.headers = { 'content-type': 'application/json' };
  }
  const res = await fetch(req.url, init);
  return { status: res.status, text: await res.text(), type: res.headers.get('content-type') };
}

for (const row of rows) {
  test(`${row.handler}: ${row.name} -> ${row.status} ${String(row.body.code)}`, async () => {
    const req = await row.setup();
    try {
      const before = snapshot();
      const sentBefore = w.transported.length;
      const now = w.clock.nowSeconds();
      const res = await send(req);
      const sends = w.transported.slice(sentBefore);
      let body: unknown;
      try {
        body = JSON.parse(res.text);
      } catch {
        body = res.text;
      }
      assert.deepEqual({ status: res.status, body }, { status: row.status, body: row.body });
      assert.match(res.type ?? '', /^application\/json\b/, 'the refusal is not sent as JSON');
      const effect = row.effect ?? { reserves: false, sends: [] };
      assert.deepEqual(sends.map(kind), effect.sends, 'the requests sent differ from those stated');
      assert.deepEqual(change(before, snapshot()), expectedChange(before, effect, req.body as Record<string, unknown>, sends, now), 'storage changed other than as stated');
    } finally {
      req.cleanup?.();
    }
  });
}

// An error that is not a refusal is not turned into one: a corrupt stored record makes the handler
// fail with 500, and nothing is stored.
test('a stored quote whose JSON is corrupt: /deliver fails with 500 and stores no delivery', async () => {
  const o = await w.freshOrder();
  const db = w.providerDb.beta;
  const quoteHash = digestOf(w.domain, 'QuoteEnvelope', o.qb.quote.message);
  const { quote_json: saved } = db.prepare('SELECT quote_json FROM quotes WHERE quote_hash = ?').get(quoteHash) as { quote_json: string };
  db.prepare('UPDATE quotes SET quote_json = ? WHERE quote_hash = ?').run('{not json', quoteHash);
  try {
    const before = snapshot();
    const r = await w.call(B('/deliver'), 'POST', deliverBody(o));
    assert.equal(r.status, 500, r.text);
    assert.deepEqual(change(before, snapshot()), {});
  } finally {
    db.prepare('UPDATE quotes SET quote_json = ? WHERE quote_hash = ?').run(saved, quoteHash);
  }
});

test('a stored delivery whose fields JSON is corrupt: /verify fails with 500 and stores no result', async () => {
  const o = await w.freshOrder();
  const r = await w.call(V('/release'), 'POST', releaseBody(o));
  assert.equal(r.status, 200, r.text);
  const receipt = parseSigned('ReleaseReceipt', JSON.parse(r.text).receipt);
  const db = w.providerDb.beta;
  const { fields_json: saved } = db.prepare('SELECT fields_json FROM deliveries WHERE delivery_id = ?').get(receipt.message.deliveryId) as { fields_json: string };
  db.prepare('UPDATE deliveries SET fields_json = ? WHERE delivery_id = ?').run('{not json', receipt.message.deliveryId);
  try {
    const before = snapshot();
    const v = await w.call(B('/verify'), 'POST', { receipt: signedToWire('ReleaseReceipt', receipt) });
    assert.equal(v.status, 500, v.text);
    assert.deepEqual(change(before, snapshot()), {});
  } finally {
    db.prepare('UPDATE deliveries SET fields_json = ? WHERE delivery_id = ?').run(saved, receipt.message.deliveryId);
  }
});

test('control: the stub\'s honest acknowledgement completes a release, so each BAD_ACK row differs from it in one field only', async () => {
  const o = await w.freshOrder();
  const restore = viaStub((_m, _p, body) => ({ status: 200, body: ackFor(body) }));
  try {
    const r = await w.call(V('/release'), 'POST', releaseBody(o));
    assert.equal(r.status, 200, r.text);
  } finally {
    restore();
  }
});

test('control: a quote whose fee equals the mandate maximum is released', async () => {
  const saved = readQuotePolicy<Record<string, unknown>>(w.providerDb.beta)!;
  let o: Order;
  writeQuotePolicy(w.providerDb.beta, { ...saved, fee: '5000000' });
  try {
    o = await w.freshOrder();
  } finally {
    writeQuotePolicy(w.providerDb.beta, saved);
  }
  assert.equal(o.qb.quote.message.fee, o.mandate.message.maxFee);
  const r = await w.call(V('/release'), 'POST', releaseBody(o));
  assert.equal(r.status, 200, r.text);
});

test('control: an acceptance and request dated at the quote expiry, with the clock there, are released', async () => {
  const o = await w.freshOrder();
  toEnd(o.qb.quote.message.quoteExpiry);
  const b = releaseBody(o);
  assert.equal(parseSigned('OrderAcceptance', b.acceptance).message.acceptedAt, o.qb.quote.message.quoteExpiry);
  const r = await w.call(V('/release'), 'POST', b);
  assert.equal(r.status, 200, r.text);
});

test('control: a release with the clock at the mandate expiry is reserved and delivered', async () => {
  const o = await orderWithBetaTtl(7200);
  const b = releaseBody(o);
  toEnd(o.mandate.message.expiry);
  const r = await w.call(V('/release'), 'POST', b);
  assert.equal(r.status, 200, r.text);
});

test('control: each builder with nothing changed is accepted by its route', async () => {
  const o = await w.freshOrder();
  const d = await w.call(B('/deliver'), 'POST', deliverBody(o));
  assert.equal(d.status, 200, d.text);
  const s = await spacedOrder();
  const r = await w.call(V('/release'), 'POST', releaseBody(s));
  assert.equal(r.status, 200, r.text);
  const v = await verifiedOrder();
  const res = await w.call(V(`/orders/${v.o.orderId}/result`), 'POST', { result: v.result, opening: v.opening });
  assert.equal(res.status, 200, res.text);
});

