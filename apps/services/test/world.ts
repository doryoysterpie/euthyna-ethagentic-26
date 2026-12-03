// Test harness: vault-release and both providers on real HTTP listeners with their own temporary
// stores, fresh keys, one shared manual clock, and a buyer that signs with its own test key.

import { mkdtempSync, readFileSync } from 'node:fs';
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
import { manualClock } from '../src/clock.ts';
import type { Pinned } from '../src/config.ts';
import { providerApp } from '../src/provider/app.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { migrateProviderStore } from '../src/provider/store.ts';
import { digestOf, parseSigned, signedToWire, signRecord, type Signed } from '../src/records/wire.ts';
import { openStore } from '../src/store.ts';
import { vaultApp } from '../src/vault/app.ts';
import { createOrder, parseBankPolicy, parseInvoice } from '../src/vault/orders.ts';
import { createOutboundClient } from '../src/vault/outbound.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { migrateVaultStore } from '../src/vault/schema.ts';

export const fixture = JSON.parse(
  readFileSync(new URL('../../../packages/shared/fixtures/order-fixture.json', import.meta.url), 'utf8'),
);
export const T0 = 1_800_000_000n;
export const ALLOWED: FieldName[] = ['vendor_id', 'payee_account_ref'];

function listen(app: Hono): Promise<{ server: ServerType; url: string }> {
  return new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) =>
      resolve({ server, url: `http://127.0.0.1:${info.port}` }),
    );
  });
}

export interface QuoteResponse {
  quote: Signed<'QuoteEnvelope'>;
  quoteWire: unknown;
  opening: { requiredFields: FieldName[]; quoteFieldsSalt: Hex };
}

/**
 * `clock` replaces the manual clock at T0, for tests whose services share time with a child process.
 * `deployVault`, when given, deploys a vault for the world's pinned roles and returns its address for the signing domain.
 */
export async function startWorld(opts: { clock?: ReturnType<typeof manualClock>; deployVault?: (pinned: Pinned) => Promise<Address> } = {}) {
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
    verifyingContract: opts.deployVault === undefined ? '0x5FbDB2315678afecb367f032d93F642f64180aa3' : await opts.deployVault(pinned),
  };
  const clock = opts.clock ?? manualClock(T0);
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
  const outbound = createOutboundClient(vaultDb, clock);
  const vault = await listen(vaultApp({ db: vaultDb, clock, domain, pinned, outbound, releaseKey: keys.release }));

  const bankPolicy = parseBankPolicy({ allowedFields: ALLOWED, maxFee: '5000000', mandateTtlSeconds: 3600 });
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

  function close() {
    vault.server.close();
    alpha.server.close();
    beta.server.close();
  }

  return {
    keys, pinned, domain, clock, vaultDb, providerDb, outbound, urls: { vault: vault.url, alpha: alpha.url, beta: beta.url },
    call, newOrder, fetchMandate, quoteFrom, accept, requestFor, releaseBody, freshOrder, forgeQuote, signMandate, counts, close,
  };
}
