import {
  commitFieldSet,
  consideredQuotesRoot,
  type FieldName,
  type OrderAcceptance,
  type RecordDomain,
  type RecordName,
  type ReleaseRequest,
} from '@euthyna/shared';
import type { DatabaseSync } from 'node:sqlite';
import type { Hex } from 'viem';
import type { Clock } from '../clock.ts';
import type { Pinned } from '../config.ts';
import { digestOf, parseSigned, signedBy, signedToWire, signRecord, type Signed } from '../records/wire.ts';
import { readStoredRelease, storeRelease } from './release-store.ts';
import { chooseQuote } from './rule.ts';

// The buyer's side of one order: fetch the mandate, collect a quote from each provider, choose by
// the rule, sign the acceptance and the release request, release, verify with the winner, forward
// the result to the bank, and assemble the audit bundle from the eight signed records and the
// metadata openings. The buyer never receives a field value or a field value salt, so the bundle
// cannot hold one. Before its first POST /release of the compliant request the buyer stores the exact
// body and the context it needs to finish (both quote openings and the rationale); a run for an order
// with a stored body sends those bytes again and asks for no new quote, so a restart is a retry, not a
// competing acceptance.

export type ProviderName = 'alpha' | 'beta';
export const PROVIDERS: readonly ProviderName[] = ['alpha', 'beta'];

export interface BuyerDeps {
  readonly domain: RecordDomain;
  readonly clock: Clock;
  readonly pinned: Pinned;
  readonly buyerKey: Hex;
  readonly vaultUrl: string;
  readonly providerUrls: Readonly<Record<ProviderName, string>>;
  /** The buyer's own store (release-store.ts). */
  readonly store: DatabaseSync;
}

type Opening = { requiredFields: FieldName[]; quoteFieldsSalt: Hex };

/** Stored with the release body: what the run needs after a restart without asking for new quotes. */
interface ReleaseContext {
  winner: ProviderName;
  openings: Record<ProviderName, Opening>;
  decisionRationale: string;
}

type Wire = { message: Record<string, unknown>; signature: Hex };

export interface WireAuditBundle {
  records: {
    mandate: Wire;
    alpha: Wire;
    beta: Wire;
    acceptance: Wire;
    releaseRequest: Wire;
    deliveryAck: Wire;
    releaseReceipt: Wire;
    result: Wire;
  };
  openings: {
    mandate: { allowedNames: FieldName[]; mandatePolicySalt: Hex };
    alpha: { requiredNames: FieldName[]; quoteFieldsSalt: Hex };
    beta: { requiredNames: FieldName[]; quoteFieldsSalt: Hex };
    result: { verdictCode: number; resultOutcomeSalt: Hex };
  };
  domain: { name: string; version: string; chainId: number; verifyingContract: string };
  decisionRationale: string;
}

export interface RunOptions {
  /** Sends a first release request for these fields, expected to be refused, before the compliant one. */
  readonly firstRequestFields?: readonly FieldName[];
  /** Keeps every response body the buyer received, for the isolation checks. */
  readonly keepResponses?: boolean;
}

export interface Refusal {
  readonly fields: readonly FieldName[];
  readonly status: number;
  readonly code: string;
  readonly outboundBefore: number;
  readonly outboundAfter: number;
}

export type BuyerOutcome = (
  | { outcome: 'SETTLEABLE'; winner: ProviderName; bankStatus: string; bundle: WireAuditBundle; refusal?: Refusal }
  | { outcome: 'NO_ELIGIBLE_PROVIDER'; decisionRationale: string; outboundBefore: number; outboundAfter: number }
) & { responses?: string[] };

export class BuyerError extends Error {}

type Sender = (url: string, text?: string) => Promise<{ status: number; json: unknown }>;
type Caller = (url: string, body?: unknown) => Promise<{ status: number; json: unknown }>;

/** Sends a body as given, byte for byte, and keeps the answer when asked to. */
function sender(responses: string[] | undefined): Sender {
  return async (url, text) => {
    const init: RequestInit = text === undefined ? {} : { method: 'POST', body: text, headers: { 'content-type': 'application/json' } };
    const res = await fetch(url, init);
    const answer = await res.text();
    responses?.push(answer);
    return { status: res.status, json: answer === '' ? null : JSON.parse(answer) };
  };
}

function caller(send: Sender): Caller {
  return (url, body) => send(url, body === undefined ? undefined : JSON.stringify(body));
}

function expecter(call: Caller) {
  return async (step: string, url: string, body?: unknown): Promise<Record<string, unknown>> => {
    const res = await call(url, body);
    if (res.status !== 200) throw new BuyerError(`${step}: HTTP ${res.status} ${JSON.stringify(res.json)}`);
    return res.json as Record<string, unknown>;
  };
}

function checked<N extends RecordName>(domain: RecordDomain, name: N, raw: unknown, signer: string, what: string): Signed<N> {
  const signed = parseSigned(name, raw);
  if (!signedBy(domain, name, signed, signer)) throw new BuyerError(`${what}: not signed by the expected key`);
  return signed;
}

export async function runOrder(deps: BuyerDeps, orderId: Hex, options: RunOptions = {}): Promise<BuyerOutcome> {
  const { domain, pinned } = deps;
  const responses = options.keepResponses === true ? [] as string[] : undefined;
  const send = sender(responses);
  const call = caller(send);
  const expectOk = expecter(call);
  const outboundCount = async () => Number(((await expectOk('outbound count', `${deps.vaultUrl}/ops/outbound-count`)) as { count: number }).count);
  const kept = responses === undefined ? {} : { responses };

  // Step 2: the signed mandate and its policy opening.
  const view = (await expectOk('mandate', `${deps.vaultUrl}/orders/${orderId}/mandate`)) as {
    mandate: unknown;
    allowedFields: FieldName[];
    mandatePolicySalt: Hex;
  };
  const mandate = checked(domain, 'Mandate', view.mandate, pinned.bankAuthority, 'mandate');
  if (mandate.message.orderId !== orderId.toLowerCase()) throw new BuyerError('mandate: order id differs');
  if (mandate.message.buyerAgent !== pinned.buyerAgent) throw new BuyerError('mandate: issued to another buyer');
  const mandateHash = digestOf(domain, 'Mandate', mandate.message);

  // Steps 3 to 5 run only when no release body is stored for this order.
  let refusal: Refusal | undefined;
  if (readStoredRelease(deps.store, orderId) === undefined) {
    // Step 3: one quote from each provider, each checked against its pinned signer and this mandate.
    const fresh = {} as Record<ProviderName, { quote: Signed<'QuoteEnvelope'> } & Opening>;
    for (const name of PROVIDERS) {
      const body = (await expectOk(`quote from ${name}`, `${deps.providerUrls[name]}/quote`, { mandate: view.mandate })) as {
        quote: unknown;
        opening: Opening;
      };
      const quote = checked(domain, 'QuoteEnvelope', body.quote, pinned.providers[name].signer, `quote from ${name}`);
      if (quote.message.orderId !== mandate.message.orderId || quote.message.mandateHash !== mandateHash) {
        throw new BuyerError(`quote from ${name}: bound to another order or mandate`);
      }
      if (commitFieldSet(body.opening.quoteFieldsSalt, body.opening.requiredFields) !== quote.message.requiredFieldsCommit) {
        throw new BuyerError(`quote from ${name}: field opening does not match its commitment`);
      }
      fresh[name] = { quote, requiredFields: body.opening.requiredFields, quoteFieldsSalt: body.opening.quoteFieldsSalt };
    }

    // Step 4: the rule picks the lowest-fee compliant quote.
    const decision = chooseQuote(
      { maxFee: mandate.message.maxFee, allowedFields: view.allowedFields },
      PROVIDERS.map((p) => ({ provider: p, fee: fresh[p].quote.message.fee, requiredFields: fresh[p].requiredFields })),
    );
    if (decision.winner === undefined) {
      // Nothing is accepted or released; the outbound counter is read on either side to show it.
      const before = await outboundCount();
      return { outcome: 'NO_ELIGIBLE_PROVIDER', decisionRationale: decision.rationale, outboundBefore: before, outboundAfter: await outboundCount(), ...kept };
    }
    const chosen = decision.winner.provider;
    const won = fresh[chosen];

    // Step 5: sign the acceptance and the release request.
    const acceptance: OrderAcceptance = {
      orderId: mandate.message.orderId,
      mandateHash,
      selectedQuoteHash: digestOf(domain, 'QuoteEnvelope', won.quote.message),
      consideredQuotesRoot: consideredQuotesRoot(PROVIDERS.map((p) => digestOf(domain, 'QuoteEnvelope', fresh[p].quote.message))),
      agreedFee: won.quote.message.fee,
      payoutRecipient: won.quote.message.payoutRecipient,
      acceptedAt: deps.clock.nowSeconds(),
    };
    const signedAcceptance = signRecord(domain, 'OrderAcceptance', acceptance, deps.buyerKey);
    const releaseBody = (fields: readonly FieldName[]) => {
      const request: ReleaseRequest = {
        orderId: mandate.message.orderId,
        acceptanceHash: digestOf(domain, 'OrderAcceptance', acceptance),
        requestedFieldsCommit: commitFieldSet(won.quoteFieldsSalt, fields),
        requestedAt: deps.clock.nowSeconds(),
      };
      return {
        mandate: view.mandate,
        quotes: PROVIDERS.map((p) => signedToWire('QuoteEnvelope', fresh[p].quote)),
        acceptance: signedToWire('OrderAcceptance', signedAcceptance),
        releaseRequest: signedToWire('ReleaseRequest', signRecord(domain, 'ReleaseRequest', request, deps.buyerKey)),
        requestedFields: fields,
        quoteFieldsSalt: won.quoteFieldsSalt,
      };
    };

    // A first request for fields the mandate does not allow, when asked for: it must be refused.
    if (options.firstRequestFields !== undefined) {
      const outboundBefore = await outboundCount();
      const res = await call(`${deps.vaultUrl}/release`, releaseBody(options.firstRequestFields));
      const code = String((res.json as { code?: unknown } | null)?.code);
      refusal = { fields: options.firstRequestFields, status: res.status, code, outboundBefore, outboundAfter: await outboundCount() };
      if (res.status === 200) throw new BuyerError('the request for a field outside the mandate was not refused');
    }

    // The compliant body is stored, with its context, before it is sent.
    const context: ReleaseContext = {
      winner: chosen,
      openings: { alpha: { requiredFields: fresh.alpha.requiredFields, quoteFieldsSalt: fresh.alpha.quoteFieldsSalt }, beta: { requiredFields: fresh.beta.requiredFields, quoteFieldsSalt: fresh.beta.quoteFieldsSalt } },
      decisionRationale: decision.rationale,
    };
    storeRelease(deps.store, orderId, { provider: chosen, body: JSON.stringify(releaseBody(won.requiredFields)), context: JSON.stringify(context) });
  }

  // From here the run works from the stored body, on a first run and after a restart alike.
  const stored = readStoredRelease(deps.store, orderId)!;
  if (stored.context === undefined) throw new BuyerError('release: a body is stored for this order without its context');
  const context = JSON.parse(stored.context) as ReleaseContext;
  const sent = JSON.parse(stored.body) as { mandate: unknown; quotes: unknown[]; acceptance: unknown; releaseRequest: unknown };
  if (digestOf(domain, 'Mandate', checked(domain, 'Mandate', sent.mandate, pinned.bankAuthority, 'stored mandate').message) !== mandateHash) {
    throw new BuyerError('release: the stored body is for another mandate');
  }
  const winner = context.winner;
  const quotes = {} as Record<ProviderName, { quote: Signed<'QuoteEnvelope'> } & Opening>;
  PROVIDERS.forEach((name, i) => {
    const quote = checked(domain, 'QuoteEnvelope', sent.quotes[i], pinned.providers[name].signer, `stored quote from ${name}`);
    const opening = context.openings[name];
    if (commitFieldSet(opening.quoteFieldsSalt, opening.requiredFields) !== quote.message.requiredFieldsCommit) {
      throw new BuyerError(`stored quote from ${name}: field opening does not match its commitment`);
    }
    quotes[name] = { quote, ...opening };
  });
  const signedAcceptance = checked(domain, 'OrderAcceptance', sent.acceptance, pinned.buyerAgent, 'stored acceptance');
  const signedRequest = checked(domain, 'ReleaseRequest', sent.releaseRequest, pinned.buyerAgent, 'stored release request');

  // Steps 6 to 8: release, sending the stored bytes. The response carries the receipt and the provider's acknowledgement only.
  const releaseRes = await send(`${deps.vaultUrl}/release`, stored.body);
  if (releaseRes.status !== 200) throw new BuyerError(`release: HTTP ${releaseRes.status} ${JSON.stringify(releaseRes.json)}`);
  const released = releaseRes.json as { receipt: unknown; ack: unknown };
  const receipt = checked(domain, 'ReleaseReceipt', released.receipt, pinned.releaseAuthority, 'receipt');
  const ack = checked(domain, 'DeliveryAck', released.ack, pinned.providers[winner].signer, 'acknowledgement');

  // Step 9: the winner runs the check and signs the result.
  const verified = (await expectOk('verify', `${deps.providerUrls[winner]}/verify`, { receipt: released.receipt })) as {
    result: unknown;
    opening: { verdictCode: number; resultOutcomeSalt: Hex };
  };
  const result = checked(domain, 'VerificationResult', verified.result, pinned.providers[winner].signer, 'result');

  // Step 10: forward the result and its opening to the bank, which records the bank-side status.
  const status = (await expectOk('result', `${deps.vaultUrl}/orders/${orderId}/result`, verified)) as { status: string };

  // Step 12: the audit bundle.
  const bundle: WireAuditBundle = {
    records: {
      mandate: signedToWire('Mandate', mandate),
      alpha: signedToWire('QuoteEnvelope', quotes.alpha.quote),
      beta: signedToWire('QuoteEnvelope', quotes.beta.quote),
      acceptance: signedToWire('OrderAcceptance', signedAcceptance),
      releaseRequest: signedToWire('ReleaseRequest', signedRequest),
      deliveryAck: signedToWire('DeliveryAck', ack),
      releaseReceipt: signedToWire('ReleaseReceipt', receipt),
      result: signedToWire('VerificationResult', result),
    },
    openings: {
      mandate: { allowedNames: view.allowedFields, mandatePolicySalt: view.mandatePolicySalt },
      alpha: { requiredNames: quotes.alpha.requiredFields, quoteFieldsSalt: quotes.alpha.quoteFieldsSalt },
      beta: { requiredNames: quotes.beta.requiredFields, quoteFieldsSalt: quotes.beta.quoteFieldsSalt },
      result: { verdictCode: verified.opening.verdictCode, resultOutcomeSalt: verified.opening.resultOutcomeSalt },
    },
    domain: { name: domain.name, version: domain.version, chainId: Number(domain.chainId), verifyingContract: domain.verifyingContract },
    decisionRationale: context.decisionRationale,
  };
  return { outcome: 'SETTLEABLE', winner, bankStatus: status.status, bundle, ...(refusal === undefined ? {} : { refusal }), ...kept };
}
