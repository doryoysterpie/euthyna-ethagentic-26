// Smoke test for the running compose stack, run inside the buyer-agent container:
//   docker compose exec -T buyer-agent node scripts/smoke-release.ts <orderId>
// Fetches the mandate, takes a quote from each provider, accepts the lowest compliant fee,
// releases, verifies, forwards the result and reads the bank-side status. It ends there: it does
// not settle the order on chain. It prints digests, fees and statuses only; the buyer never holds
// a field value or a value salt.
//
// Every step runs inside a named stage. A stage that gets a status other than 200, a body it cannot
// read, a transport error, a record that fails a check, or no eligible provider ends the run with
// exit 1 and prints that stage, with the check's code and subject when a check failed.
// The checks (src/buyer/checks.ts) are the repository verifier's, applied as each record arrives:
// the mandate and its allowed-field opening before any quote is requested; each quote and its
// opening, chosen or not, before one is chosen; the acknowledgement and the receipt, and every link
// between them and what the buyer signed, before the release stage passes; the verification
// result and its outcome opening before it is forwarded.
// The run exits 0 only when the bank status is terminal: CHECK_MATCHED or HOLD_FOR_MANUAL_CALLBACK.
// The signed release body is written to the buyer's store before the first POST /release. If a
// body is already stored for the order, as after a restart, those exact bytes are sent again and
// nothing is signed.

import { commitFieldSet, consideredQuotesRoot, type OrderAcceptance, type ReleaseRequest } from '@euthyna/shared';
import type { Hex } from 'viem';
import { CheckFailure, checkMandate, checkQuote, checkRelease, checkResult, eligible, releaseContext, type MandateView, type Quoted } from '../src/buyer/checks.ts';
import { migrateBuyerStore, readStoredRelease, storeRelease } from '../src/buyer/release-store.ts';
import { parseStrictJson } from '../src/chain/strict-json.ts';
import { clockFromEnv, readClock } from '../src/clock.ts';
import { domainFromEnv, keyFromEnv, loadPinned } from '../src/config.ts';
import { digestOf, signedToWire, signRecord } from '../src/records/wire.ts';
import { storePath } from '../src/roles.ts';
import { openStore } from '../src/store.ts';

const orderArg = process.argv[2] as Hex | undefined;
if (orderArg === undefined) {
  console.error('usage: smoke-release.ts <orderId>');
  process.exit(2);
}
const orderId: Hex = orderArg;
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

class StageFailure extends Error {
  readonly detail: Record<string, unknown>;
  constructor(detail: Record<string, unknown>) {
    super('stage failed');
    this.detail = detail;
  }
}

/** A response whose status is not 200 fails the stage it is read in. */
function expectOk(res: { status: number; text: string }): { status: number; text: string } {
  if (res.status !== 200) throw new StageFailure({ status: res.status, body: res.text });
  return res;
}

/** Runs one named stage. Any failure inside it, a thrown error included, ends the run with exit 1 naming it. */
async function stage<T>(name: string, work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (err) {
    const detail =
      err instanceof StageFailure
        ? err.detail
        : err instanceof CheckFailure
          ? { code: err.code, subject: err.subject }
          : { error: err instanceof Error ? `${err.name}: ${err.message}${err.cause instanceof Error ? ` (${err.cause.message})` : ''}` : String(err) };
    console.log(JSON.stringify({ orderId, failedStage: name, ...detail }));
    process.exit(1);
  }
}

const TERMINAL = ['CHECK_MATCHED', 'HOLD_FOR_MANUAL_CALLBACK'];

const { domain, clock, pinned, buyerKey } = await stage('configuration', () => {
  const pinned = loadPinned(process.env.ADDRESSES_FILE ?? '/app/docker/addresses.json');
  return { domain: domainFromEnv(), clock: clockFromEnv(), pinned, buyerKey: keyFromEnv('BUYER_AGENT_PRIVATE_KEY', pinned.buyerAgent) };
});

const store = await stage('open the buyer store', () => {
  const db = openStore(storePath(process.env.DATA_DIR ?? '/data', 'buyer-agent'));
  migrateBuyerStore(db);
  return db;
});

/** Takes quotes, chooses, and signs the acceptance and the release request; returns the body to send. */
async function signRelease(): Promise<{ provider: 'alpha' | 'beta'; body: string }> {
  const m = await stage('mandate', async () => checkMandate(domain, pinned, orderId, parseStrictJson(expectOk(await call(`${VAULT}/orders/${orderId}/mandate`)).text)));
  const quotes: Quoted[] = [];
  for (const name of ['alpha', 'beta'] as const) {
    quotes.push(
      await stage(`quote from ${name}`, async () => checkQuote(domain, pinned, name, m, parseStrictJson(expectOk(await call(`${PROVIDERS[name]}/quote`, { mandate: m.wire })).text))),
    );
  }
  const winner = await stage('choose a provider', () => {
    const now = readClock(clock);
    const compliant = quotes.filter((q) => eligible(pinned, m, q, now)).sort((a, b) => (a.quote.message.fee < b.quote.message.fee ? -1 : 1));
    if (compliant[0] === undefined) throw new StageFailure({ outcome: 'NO_ELIGIBLE_PROVIDER' });
    return compliant[0];
  });
  return stage('sign the release', () => signFor(m, quotes, winner));
}

function signFor(m: MandateView, quotes: Quoted[], winner: Quoted): { provider: 'alpha' | 'beta'; body: string } {
  const acceptance: OrderAcceptance = {
    orderId: m.mandate.message.orderId,
    mandateHash: m.digest,
    selectedQuoteHash: digestOf(domain, 'QuoteEnvelope', winner.quote.message),
    consideredQuotesRoot: consideredQuotesRoot(quotes.map((q) => digestOf(domain, 'QuoteEnvelope', q.quote.message))),
    agreedFee: winner.quote.message.fee,
    payoutRecipient: winner.quote.message.payoutRecipient,
    acceptedAt: readClock(clock),
  };
  const signedAcceptance = signRecord(domain, 'OrderAcceptance', acceptance, buyerKey);
  const request: ReleaseRequest = {
    orderId: m.mandate.message.orderId,
    acceptanceHash: digestOf(domain, 'OrderAcceptance', acceptance),
    requestedFieldsCommit: commitFieldSet(winner.quoteFieldsSalt, winner.requiredFields),
    requestedAt: readClock(clock),
  };
  const releaseBody = {
    mandate: m.wire,
    quotes: quotes.map((q) => signedToWire('QuoteEnvelope', q.quote)),
    acceptance: signedToWire('OrderAcceptance', signedAcceptance),
    releaseRequest: signedToWire('ReleaseRequest', signRecord(domain, 'ReleaseRequest', request, buyerKey)),
    requestedFields: winner.requiredFields,
    quoteFieldsSalt: winner.quoteFieldsSalt,
  };
  return { provider: winner.name, body: JSON.stringify(releaseBody) };
}

const saved = await stage('read the stored release', () => readStoredRelease(store, orderId));
const signed = saved ?? (await signRelease());
const release = saved ?? (await stage('store the release', () => storeRelease(store, orderId, signed)));
const ctx = await stage('check the release body', () => {
  if (release.provider !== 'alpha' && release.provider !== 'beta') throw new StageFailure({ provider: release.provider });
  return releaseContext(domain, pinned, release.provider, release.body);
});

const { released, checked } = await stage('release', async () => {
  const r = expectOk(await send(`${VAULT}/release`, release.body));
  return { released: r, checked: checkRelease(domain, pinned, ctx, parseStrictJson(r.text)) };
});
const retried = await stage('release retry', async () => expectOk(await send(`${VAULT}/release`, release.body)));
await stage('release retry with the same bytes', () => {
  if (retried.text !== released.text) throw new StageFailure({ body: retried.text });
});
const verified = await stage('verify', async () => {
  const r = expectOk(await call(`${PROVIDERS[ctx.winner]}/verify`, { receipt: signedToWire('ReleaseReceipt', checked.receipt) }));
  const v = parseStrictJson(r.text) as { result: unknown; opening: unknown };
  checkResult(domain, pinned, ctx, checked, v);
  return { status: r.status, result: v.result, opening: v.opening };
});
const recorded = await stage('result', async () => expectOk(await call(`${VAULT}/orders/${orderId}/result`, { result: verified.result, opening: verified.opening })));
const statusRes = await stage('status', async () => expectOk(await call(`${VAULT}/orders/${orderId}/status`)));
const bankStatus = await stage('bank status present', () => {
  const s = (parseStrictJson(statusRes.text) as { status?: unknown }).status;
  if (typeof s !== 'string' || !TERMINAL.includes(s)) throw new StageFailure({ body: statusRes.text });
  return s;
});

console.log(
  JSON.stringify({
    orderId,
    winner: ctx.winner,
    fee: ctx.acceptance.message.agreedFee.toString(),
    replayed: saved !== undefined,
    release: released.status,
    releaseResponseKeys: Object.keys(parseStrictJson(released.text) as object).sort(),
    retrySameBytes: retried.text === released.text,
    receiptDigest: checked.receiptDigest,
    verify: verified.status,
    resultRecorded: recorded.status,
    bankStatus,
  }),
);
