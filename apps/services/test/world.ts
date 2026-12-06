// Test harness: vault-release and both providers on real HTTP listeners with their own temporary
// stores, fresh keys, one shared manual clock, and a buyer that signs with its own test key.

import { mkdtempSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import {
  commitFieldSet,
  consideredQuotesRoot,
  type FieldName,
  type Mandate,
  type OrderAcceptance,
  type QuoteEnvelope,
  type RecordDomain,
  type ReleaseRequest,
} from '@euthyna/shared';
import type { Hono } from 'hono';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { fixture } from './order-fixture.ts';
import { manualClock } from '../src/clock.ts';
import type { Pinned } from '../src/config.ts';
import { providerApp } from '../src/provider/app.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { migrateProviderStore } from '../src/provider/store.ts';
import { digestOf, parseSigned, signedToWire, signRecord, type Signed } from '../src/records/wire.ts';
import { openStore } from '../src/store.ts';
import { vaultApp } from '../src/vault/app.ts';
import { createOrder, parseBankPolicy, parseInvoice } from '../src/vault/orders.ts';
import { connectionPerSend, createOutboundClient } from '../src/vault/outbound.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { migrateVaultStore } from '../src/vault/schema.ts';

export { fixture };

/** apps/services/scenarios/invoice.json: every leaf long enough for the leak scanner to look for. */
export const scenarioInvoice = JSON.parse(readFileSync(new URL('../scenarios/invoice.json', import.meta.url), 'utf8')) as Record<string, unknown>;

export const T0 = 1_800_000_000n;
export const ALLOWED: FieldName[] = ['vendor_id', 'payee_account_ref'];

function listen(app: Hono): Promise<{ server: ServerType; url: string }> {
  return new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) =>
      resolve({ server, url: `http://127.0.0.1:${info.port}` }),
    );
  });
}

/** One request the outbound client handed to its transport: what actually left the release service. */
export interface Transported {
  readonly origin: string;
  readonly method: string;
  readonly path: string;
  readonly bodyBytes: number;
}

/** Every column of every row of every table in `stores`, rows as JSON with integers as decimal strings, sorted. */
export function snapshotStores(stores: Record<string, DatabaseSync>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [label, db] of Object.entries(stores)) {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
    for (const { name } of tables) {
      const stmt = db.prepare(`SELECT * FROM "${name}"`);
      stmt.setReadBigInts(true);
      out[`${label}.${name}`] = (stmt.all() as object[]).map((r) => JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).sort();
    }
  }
  return out;
}

/** The rows added (+) and removed (-) between two snapshots, by table, each row in full. */
export function storeChange(a: Record<string, string[]>, b: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const t of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const A = new Set(a[t] ?? []);
    const B = new Set(b[t] ?? []);
    const rows = [...(b[t] ?? []).filter((r) => !A.has(r)).map((r) => `+ ${r}`), ...(a[t] ?? []).filter((r) => !B.has(r)).map((r) => `- ${r}`)];
    if (rows.length > 0) out[t] = rows.sort();
  }
  return out;
}

export interface QuoteResponse {
  quote: Signed<'QuoteEnvelope'>;
  quoteWire: unknown;
  opening: { requiredFields: FieldName[]; quoteFieldsSalt: Hex };
}

/**
 * `clock` replaces the manual clock at T0, for tests whose services share time with a child process.
 * `verifyingContract` replaces the signing domain's contract, for tests that settle on a local chain.
 * `outboundFetch` supplies the transport used by the recording client; by default, the vault's own (`connectionPerSend`).
 * `outboundTimeoutMs` replaces the outbound client's 10,000 ms exchange timeout, for tests that hold a /deliver at a barrier.
 * `deployVault`, when given, deploys a vault for the world's pinned roles and returns its address for the signing domain.
 */
export async function startWorld(options: {
  clock?: ReturnType<typeof manualClock>;
  verifyingContract?: Hex;
  outboundFetch?: typeof fetch;
  outboundTimeoutMs?: number;
  onReservationDecision?: Parameters<typeof vaultApp>[0]['onReservationDecision'];
  deployVault?: (pinned: Pinned) => Promise<Address>;
} = {}) {
  const keys = {
    bank: generatePrivateKey(),
    release: generatePrivateKey(),
    buyer: generatePrivateKey(),
    alpha: generatePrivateKey(),
    beta: generatePrivateKey(),
  };
  const pinned: Pinned = {
    bankAuthority: privateKeyToAddress(keys.bank),
    releaseAuthority: privateKeyToAddress(keys.release),
    buyerAgent: privateKeyToAddress(keys.buyer),
    providers: {
      alpha: { signer: privateKeyToAddress(keys.alpha), payout: privateKeyToAddress(generatePrivateKey()) },
      beta: { signer: privateKeyToAddress(keys.beta), payout: privateKeyToAddress(generatePrivateKey()) },
    },
  };
  const domain: RecordDomain = {
    name: 'SettlementVault',
    version: '1',
    chainId: 31337,
    verifyingContract:
      options.verifyingContract ?? (options.deployVault === undefined ? '0x5FbDB2315678afecb367f032d93F642f64180aa3' : await options.deployVault(pinned)),
  };
  const clock = options.clock ?? manualClock(T0);
  const dir = mkdtempSync(join(tmpdir(), 'world-'));

  const providerDb = { alpha: openStore(join(dir, 'alpha.sqlite')), beta: openStore(join(dir, 'beta.sqlite')) };
  migrateProviderStore(providerDb.alpha);
  migrateProviderStore(providerDb.beta);
  setQuotePolicy(providerDb.alpha, { fee: '3000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 });
  setQuotePolicy(providerDb.beta, { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 });
  const provider = (name: 'alpha' | 'beta') =>
    providerApp({ name, db: providerDb[name], clock, domain, pinned, identity: pinned.providers[name], signerKey: keys[name] });
  const alpha = await listen(provider('alpha'));
  const beta = await listen(provider('beta'));

  const vaultDb = openStore(join(dir, 'vault.sqlite'));
  migrateVaultStore(vaultDb);
  seedRoutes(vaultDb, [
    { providerSigner: pinned.providers.alpha.signer, baseUrl: alpha.url, payoutAddress: pinned.providers.alpha.payout },
    { providerSigner: pinned.providers.beta.signer, baseUrl: beta.url, payoutAddress: pinned.providers.beta.payout },
  ]);
  const transported: Transported[] = [];
  const recordingFetch: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = init?.body;
    transported.push({ origin: url.origin, method: init?.method ?? 'GET', path: url.pathname, bodyBytes: typeof body === 'string' ? Buffer.byteLength(body) : 0 });
    return (options.outboundFetch ?? connectionPerSend)(input, init);
  };
  const outbound = createOutboundClient(vaultDb, clock, recordingFetch, options.outboundTimeoutMs === undefined ? {} : { timeoutMs: options.outboundTimeoutMs });
  const vault = await listen(vaultApp({
    db: vaultDb, clock, domain, pinned, outbound, releaseKey: keys.release,
    onReservationDecision: (kind) => options.onReservationDecision?.(kind),
  }));

  const bankPolicy = parseBankPolicy({ allowedFields: ALLOWED, maxFee: '5000000', mandateTtlSeconds: 3600 });
  /** Creates an order for `invoice`, by default the shared fixture's. */
  const newOrder = (invoice: unknown = fixture.invoice) =>
    createOrder({ db: vaultDb, clock, domain, buyerAgent: pinned.buyerAgent, bankKey: keys.bank }, bankPolicy, parseInvoice(invoice));

  async function call(url: string, method: 'GET' | 'POST', body?: unknown) {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { 'content-type': 'application/json' };
    }
    const res = await fetch(url, init);
    return { status: res.status, text: await res.text() };
  }

  // Buyer-side helpers.
  async function fetchMandate(orderId: Hex) {
    const res = await call(`${vault.url}/orders/${orderId}/mandate`, 'GET');
    const body = JSON.parse(res.text) as { mandate: unknown; allowedFields: FieldName[] };
    return { mandate: parseSigned('Mandate', body.mandate), wire: body.mandate, text: res.text };
  }

  async function quoteFrom(name: 'alpha' | 'beta', mandateWire: unknown): Promise<QuoteResponse> {
    const res = await call(`${name === 'alpha' ? alpha.url : beta.url}/quote`, 'POST', { mandate: mandateWire });
    if (res.status !== 200) throw new Error(`quote ${name}: ${res.status} ${res.text}`);
    const body = JSON.parse(res.text) as { quote: unknown; opening: QuoteResponse['opening'] };
    return { quote: parseSigned('QuoteEnvelope', body.quote), quoteWire: body.quote, opening: body.opening };
  }

  function accept(
    mandate: Signed<'Mandate'>,
    winner: Signed<'QuoteEnvelope'>,
    considered: Signed<'QuoteEnvelope'>[],
    override: Partial<OrderAcceptance> = {},
    signingKey: Hex = keys.buyer,
  ): Signed<'OrderAcceptance'> {
    const message: OrderAcceptance = {
      orderId: mandate.message.orderId,
      mandateHash: digestOf(domain, 'Mandate', mandate.message),
      selectedQuoteHash: digestOf(domain, 'QuoteEnvelope', winner.message),
      consideredQuotesRoot: consideredQuotesRoot(considered.map((q) => digestOf(domain, 'QuoteEnvelope', q.message))),
      agreedFee: winner.message.fee,
      payoutRecipient: winner.message.payoutRecipient,
      acceptedAt: clock.nowSeconds(),
      ...override,
    };
    return signRecord(domain, 'OrderAcceptance', message, signingKey);
  }

  function requestFor(
    acceptance: Signed<'OrderAcceptance'>,
    names: FieldName[],
    quoteFieldsSalt: Hex,
    override: Partial<ReleaseRequest> = {},
    signingKey: Hex = keys.buyer,
  ): Signed<'ReleaseRequest'> {
    const message: ReleaseRequest = {
      orderId: acceptance.message.orderId,
      acceptanceHash: digestOf(domain, 'OrderAcceptance', acceptance.message),
      requestedFieldsCommit: commitFieldSet(quoteFieldsSalt, names),
      requestedAt: clock.nowSeconds(),
      ...override,
    };
    return signRecord(domain, 'ReleaseRequest', message, signingKey);
  }

  function releaseBody(parts: {
    mandate: Signed<'Mandate'>;
    quotes: Signed<'QuoteEnvelope'>[];
    acceptance: Signed<'OrderAcceptance'>;
    request: Signed<'ReleaseRequest'>;
    names: string[];
    quoteFieldsSalt: Hex;
    extra?: Record<string, unknown>;
  }) {
    return {
      mandate: signedToWire('Mandate', parts.mandate),
      quotes: parts.quotes.map((q) => signedToWire('QuoteEnvelope', q)),
      acceptance: signedToWire('OrderAcceptance', parts.acceptance),
      releaseRequest: signedToWire('ReleaseRequest', parts.request),
      requestedFields: parts.names,
      quoteFieldsSalt: parts.quoteFieldsSalt,
      ...parts.extra,
    };
  }

  /** A fresh order, its mandate and a quote from each provider. */
  async function freshOrder() {
    const { orderId } = newOrder();
    const { mandate, wire } = await fetchMandate(orderId);
    const qa = await quoteFrom('alpha', wire);
    const qb = await quoteFrom('beta', wire);
    return { orderId, mandate, qa, qb };
  }

  /** Signs a quote with an arbitrary key, for forged-quote cases. */
  function forgeQuote(message: QuoteEnvelope, key: Hex): Signed<'QuoteEnvelope'> {
    return signRecord(domain, 'QuoteEnvelope', message, key);
  }

  function signMandate(message: Mandate): Signed<'Mandate'> {
    return signRecord(domain, 'Mandate', message, keys.bank);
  }

  const counts = () => ({
    reservations: Number((vaultDb.prepare('SELECT COUNT(*) AS n FROM reservations').get() as { n: number }).n),
    outbound: outbound.count(),
    alphaDeliveries: Number((providerDb.alpha.prepare('SELECT COUNT(*) AS n FROM deliveries').get() as { n: number }).n),
    betaDeliveries: Number((providerDb.beta.prepare('SELECT COUNT(*) AS n FROM deliveries').get() as { n: number }).n),
  });

  /** Every row of every table in the vault store and both provider stores. */
  const snapshot = () => snapshotStores({ vault: vaultDb, alpha: providerDb.alpha, beta: providerDb.beta });

  function close() {
    vault.server.close();
    alpha.server.close();
    beta.server.close();
  }

  return {
    keys, pinned, domain, clock, vaultDb, providerDb, outbound, urls: { vault: vault.url, alpha: alpha.url, beta: beta.url },
    call, newOrder, fetchMandate, quoteFrom, accept, requestFor, releaseBody, freshOrder, forgeQuote, signMandate, counts, close,
    transported, snapshot,
  };
}
