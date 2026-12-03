// Smoke test for the running compose stack, run inside the buyer-agent container:
//   docker compose exec -T buyer-agent node scripts/smoke-release.ts <orderId>
// Fetches the mandate, takes a quote from each provider, accepts the lowest compliant fee,
// releases, verifies, forwards the result and reads the bank-side status. It prints digests,
// fees and statuses only; the buyer never holds a field value or a value salt.

import { commitFieldSet, consideredQuotesRoot, type FieldName, type OrderAcceptance, type ReleaseRequest } from '@euthyna/shared';
import type { Hex } from 'viem';
import { clockFromEnv } from '../src/clock.ts';
import { domainFromEnv, keyFromEnv, loadPinned } from '../src/config.ts';
import { digestOf, parseSigned, signedToWire, signRecord, type Signed } from '../src/records/wire.ts';

const orderId = process.argv[2] as Hex | undefined;
if (orderId === undefined) {
  console.error('usage: smoke-release.ts <orderId>');
  process.exit(2);
}
const pinned = loadPinned(process.env.ADDRESSES_FILE ?? '/app/docker/addresses.json');
const domain = domainFromEnv();
const clock = clockFromEnv();
const buyerKey = keyFromEnv('BUYER_AGENT_PRIVATE_KEY', pinned.buyerAgent);
const VAULT = process.env.VAULT_URL ?? 'http://vault-release:8080';
const PROVIDERS = {
  alpha: process.env.PROVIDER_ALPHA_URL ?? 'http://provider-alpha:8080',
  beta: process.env.PROVIDER_BETA_URL ?? 'http://provider-beta:8080',
};

async function call(url: string, body?: unknown): Promise<{ status: number; text: string }> {
  const init: RequestInit = body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const res = await fetch(url, init);
  return { status: res.status, text: await res.text() };
}

const view = JSON.parse((await call(`${VAULT}/orders/${orderId}/mandate`)).text) as { mandate: unknown; allowedFields: FieldName[] };
const mandate = parseSigned('Mandate', view.mandate);

const quotes: Array<{ name: 'alpha' | 'beta'; quote: Signed<'QuoteEnvelope'>; requiredFields: FieldName[]; quoteFieldsSalt: Hex }> = [];
for (const name of ['alpha', 'beta'] as const) {
  const res = await call(`${PROVIDERS[name]}/quote`, { mandate: view.mandate });
  if (res.status !== 200) throw new Error(`quote from ${name}: ${res.status} ${res.text}`);
  const body = JSON.parse(res.text) as { quote: unknown; opening: { requiredFields: FieldName[]; quoteFieldsSalt: Hex } };
  quotes.push({ name, quote: parseSigned('QuoteEnvelope', body.quote), ...body.opening });
}
const compliant = quotes
  .filter((q) => q.quote.message.fee <= mandate.message.maxFee && q.requiredFields.every((n) => view.allowedFields.includes(n)))
  .sort((a, b) => (a.quote.message.fee < b.quote.message.fee ? -1 : 1));
const winner = compliant[0];
if (winner === undefined) {
  console.log(JSON.stringify({ orderId, outcome: 'NO_ELIGIBLE_PROVIDER' }));
  process.exit(0);
}

const acceptance: OrderAcceptance = {
  orderId,
  mandateHash: digestOf(domain, 'Mandate', mandate.message),
  selectedQuoteHash: digestOf(domain, 'QuoteEnvelope', winner.quote.message),
  consideredQuotesRoot: consideredQuotesRoot(quotes.map((q) => digestOf(domain, 'QuoteEnvelope', q.quote.message))),
  agreedFee: winner.quote.message.fee,
  payoutRecipient: winner.quote.message.payoutRecipient,
  acceptedAt: clock.nowSeconds(),
};
const signedAcceptance = signRecord(domain, 'OrderAcceptance', acceptance, buyerKey);
const request: ReleaseRequest = {
  orderId,
  acceptanceHash: digestOf(domain, 'OrderAcceptance', acceptance),
  requestedFieldsCommit: commitFieldSet(winner.quoteFieldsSalt, winner.requiredFields),
  requestedAt: clock.nowSeconds(),
};
const releaseBody = {
  mandate: view.mandate,
  quotes: quotes.map((q) => signedToWire('QuoteEnvelope', q.quote)),
  acceptance: signedToWire('OrderAcceptance', signedAcceptance),
  releaseRequest: signedToWire('ReleaseRequest', signRecord(domain, 'ReleaseRequest', request, buyerKey)),
  requestedFields: winner.requiredFields,
  quoteFieldsSalt: winner.quoteFieldsSalt,
};

const released = await call(`${VAULT}/release`, releaseBody);
const retried = await call(`${VAULT}/release`, releaseBody);
if (released.status !== 200) {
  console.log(JSON.stringify({ orderId, winner: winner.name, release: released.status, body: JSON.parse(released.text) }));
  process.exit(1);
}
const { receipt } = JSON.parse(released.text) as { receipt: unknown; ack: unknown };
const verified = await call(`${PROVIDERS[winner.name]}/verify`, { receipt });
const { result, opening } = JSON.parse(verified.text) as { result: unknown; opening: unknown };
const recorded = await call(`${VAULT}/orders/${orderId}/result`, { result, opening });
const status = JSON.parse((await call(`${VAULT}/orders/${orderId}/status`)).text) as { status: string };

console.log(
  JSON.stringify({
    orderId,
    winner: winner.name,
    fee: winner.quote.message.fee.toString(),
    release: released.status,
    releaseResponseKeys: Object.keys(JSON.parse(released.text)).sort(),
    retrySameBytes: retried.text === released.text,
    receiptDigest: digestOf(domain, 'ReleaseReceipt', parseSigned('ReleaseReceipt', receipt).message),
    verify: verified.status,
    resultRecorded: recorded.status,
    bankStatus: status.status,
  }),
);
