// Smoke test for the running compose stack, run inside the buyer-agent container:
//   docker compose exec -T buyer-agent node scripts/smoke-release.ts <orderId>
// Fetches the mandate, takes a quote from each provider, accepts the lowest compliant fee,
// releases, verifies, forwards the result and reads the bank-side status. It prints digests,
// fees and statuses only; the buyer never holds a field value or a value salt.
// The signed release body is written to the buyer's store before the first POST /release. If a
// body is already stored for the order, as after a restart, those exact bytes are sent again and
// nothing is signed.

import { commitFieldSet, consideredQuotesRoot, type FieldName, type OrderAcceptance, type ReleaseRequest } from '@euthyna/shared';
import type { Hex } from 'viem';
import { migrateBuyerStore, readStoredRelease, storeRelease } from '../src/buyer/release-store.ts';
import { clockFromEnv } from '../src/clock.ts';
import { domainFromEnv, keyFromEnv, loadPinned } from '../src/config.ts';
import { digestOf, parseSigned, signedToWire, signRecord, type Signed } from '../src/records/wire.ts';
import { storePath } from '../src/roles.ts';
import { openStore } from '../src/store.ts';

const orderArg = process.argv[2] as Hex | undefined;
if (orderArg === undefined) {
  console.error('usage: smoke-release.ts <orderId>');
  process.exit(2);
}
const orderId: Hex = orderArg;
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
  return send(url, body === undefined ? undefined : JSON.stringify(body));
}

/** Sends `text` as the request body exactly as given. */
async function send(url: string, text?: string): Promise<{ status: number; text: string }> {
  const init: RequestInit = text === undefined ? {} : { method: 'POST', body: text, headers: { 'content-type': 'application/json' } };
  const res = await fetch(url, init);
  return { status: res.status, text: await res.text() };
}

/** Every response goes through here: a stage whose status is not 200 ends the run with exit 1. */
function expectOk(stage: string, res: { status: number; text: string }): { status: number; text: string } {
  if (res.status !== 200) {
    console.log(JSON.stringify({ orderId, failedStage: stage, status: res.status, body: res.text }));
    process.exit(1);
  }
  return res;
}

const store = openStore(storePath(process.env.DATA_DIR ?? '/data', 'buyer-agent'));
migrateBuyerStore(store);

/** Takes quotes, chooses, and signs the acceptance and the release request; returns the body to send. */
async function signRelease(): Promise<{ provider: 'alpha' | 'beta'; body: string }> {
  const view = JSON.parse(expectOk('mandate', await call(`${VAULT}/orders/${orderId}/mandate`)).text) as { mandate: unknown; allowedFields: FieldName[] };
  const mandate = parseSigned('Mandate', view.mandate);

  const quotes: Array<{ name: 'alpha' | 'beta'; quote: Signed<'QuoteEnvelope'>; requiredFields: FieldName[]; quoteFieldsSalt: Hex }> = [];
  for (const name of ['alpha', 'beta'] as const) {
    const res = expectOk(`quote from ${name}`, await call(`${PROVIDERS[name]}/quote`, { mandate: view.mandate }));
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
  return { provider: winner.name, body: JSON.stringify(releaseBody) };
}

const saved = readStoredRelease(store, orderId);
const release = saved ?? storeRelease(store, orderId, await signRelease());
const winnerName = release.provider as 'alpha' | 'beta';
const fee = parseSigned('OrderAcceptance', (JSON.parse(release.body) as { acceptance: unknown }).acceptance).message.agreedFee;

const released = expectOk('release', await send(`${VAULT}/release`, release.body));
const retried = expectOk('release retry', await send(`${VAULT}/release`, release.body));
if (retried.text !== released.text) expectOk('release retry with the same bytes', { status: 0, text: retried.text });
const { receipt } = JSON.parse(released.text) as { receipt: unknown; ack: unknown };
const verified = expectOk('verify', await call(`${PROVIDERS[winnerName]}/verify`, { receipt }));
const { result, opening } = JSON.parse(verified.text) as { result: unknown; opening: unknown };
const recorded = expectOk('result', await call(`${VAULT}/orders/${orderId}/result`, { result, opening }));
const statusRes = expectOk('status', await call(`${VAULT}/orders/${orderId}/status`));
const status = JSON.parse(statusRes.text) as { status?: unknown };
if (typeof status.status !== 'string' || status.status === '') expectOk('bank status present', { status: 0, text: statusRes.text });

console.log(
  JSON.stringify({
    orderId,
    winner: winnerName,
    fee: fee.toString(),
    replayed: saved !== undefined,
    release: released.status,
    releaseResponseKeys: Object.keys(JSON.parse(released.text)).sort(),
    retrySameBytes: retried.text === released.text,
    receiptDigest: digestOf(domain, 'ReleaseReceipt', parseSigned('ReleaseReceipt', receipt).message),
    verify: verified.status,
    resultRecorded: recorded.status,
    bankStatus: status.status,
  }),
);
