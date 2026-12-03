import {
  commitFieldSet,
  consideredQuotesRoot,
  type FieldName,
  type OrderAcceptance,
  type RecordDomain,
  type RecordName,
  type ReleaseRequest,
} from '@euthyna/shared';
import type { Hex } from 'viem';
import type { Clock } from '../clock.ts';
import type { Pinned } from '../config.ts';
import { digestOf, parseSigned, signedBy, signedToWire, signRecord, type Signed } from '../records/wire.ts';
import { chooseQuote } from './rule.ts';

// The buyer's side of one order: fetch the mandate, collect a quote from each provider, choose by
// the rule, sign the acceptance and the release request, release, verify with the winner, forward
// the result to the bank, and assemble the audit bundle from the eight signed records and the
// metadata openings. The buyer never receives a field value or a field value salt, so the bundle
// cannot hold one.

export type ProviderName = 'alpha' | 'beta';
export const PROVIDERS: readonly ProviderName[] = ['alpha', 'beta'];

export interface BuyerDeps {
  readonly domain: RecordDomain;
  readonly clock: Clock;
  readonly pinned: Pinned;
  readonly buyerKey: Hex;
  readonly vaultUrl: string;
  readonly providerUrls: Readonly<Record<ProviderName, string>>;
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

export type BuyerOutcome =
  | { outcome: 'SETTLEABLE'; winner: ProviderName; bankStatus: string; bundle: WireAuditBundle }
  | { outcome: 'NO_ELIGIBLE_PROVIDER'; decisionRationale: string };

export class BuyerError extends Error {}

async function call(url: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const init: RequestInit =
    body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const res = await fetch(url, init);
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

async function expectOk(step: string, url: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await call(url, body);
  if (res.status !== 200) throw new BuyerError(`${step}: HTTP ${res.status} ${JSON.stringify(res.json)}`);
  return res.json as Record<string, unknown>;
}

function checked<N extends RecordName>(domain: RecordDomain, name: N, raw: unknown, signer: string, what: string): Signed<N> {
  const signed = parseSigned(name, raw);
  if (!signedBy(domain, name, signed, signer)) throw new BuyerError(`${what}: not signed by the expected key`);
  return signed;
}

export async function runOrder(deps: BuyerDeps, orderId: Hex): Promise<BuyerOutcome> {
  const { domain, pinned } = deps;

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

  // Step 3: one quote from each provider, each checked against its pinned signer and this mandate.
  const quotes = {} as Record<ProviderName, { quote: Signed<'QuoteEnvelope'>; requiredFields: FieldName[]; quoteFieldsSalt: Hex }>;
  for (const name of PROVIDERS) {
    const body = (await expectOk(`quote from ${name}`, `${deps.providerUrls[name]}/quote`, { mandate: view.mandate })) as {
      quote: unknown;
      opening: { requiredFields: FieldName[]; quoteFieldsSalt: Hex };
    };
    const quote = checked(domain, 'QuoteEnvelope', body.quote, pinned.providers[name].signer, `quote from ${name}`);
    if (quote.message.orderId !== mandate.message.orderId || quote.message.mandateHash !== mandateHash) {
      throw new BuyerError(`quote from ${name}: bound to another order or mandate`);
    }
    if (commitFieldSet(body.opening.quoteFieldsSalt, body.opening.requiredFields) !== quote.message.requiredFieldsCommit) {
      throw new BuyerError(`quote from ${name}: field opening does not match its commitment`);
    }
    quotes[name] = { quote, requiredFields: body.opening.requiredFields, quoteFieldsSalt: body.opening.quoteFieldsSalt };
  }

  // Step 4: the rule picks the lowest-fee compliant quote.
  const decision = chooseQuote(
    { maxFee: mandate.message.maxFee, allowedFields: view.allowedFields },
    PROVIDERS.map((p) => ({ provider: p, fee: quotes[p].quote.message.fee, requiredFields: quotes[p].requiredFields })),
  );
  if (decision.winner === undefined) return { outcome: 'NO_ELIGIBLE_PROVIDER', decisionRationale: decision.rationale };
  const winner = decision.winner.provider;
  const won = quotes[winner];

  // Step 5: sign the acceptance and the release request.
  const acceptance: OrderAcceptance = {
    orderId: mandate.message.orderId,
    mandateHash,
    selectedQuoteHash: digestOf(domain, 'QuoteEnvelope', won.quote.message),
    consideredQuotesRoot: consideredQuotesRoot(PROVIDERS.map((p) => digestOf(domain, 'QuoteEnvelope', quotes[p].quote.message))),
    agreedFee: won.quote.message.fee,
    payoutRecipient: won.quote.message.payoutRecipient,
    acceptedAt: deps.clock.nowSeconds(),
  };
  const signedAcceptance = signRecord(domain, 'OrderAcceptance', acceptance, deps.buyerKey);
  const request: ReleaseRequest = {
    orderId: mandate.message.orderId,
    acceptanceHash: digestOf(domain, 'OrderAcceptance', acceptance),
    requestedFieldsCommit: commitFieldSet(won.quoteFieldsSalt, won.requiredFields),
    requestedAt: deps.clock.nowSeconds(),
  };
  const signedRequest = signRecord(domain, 'ReleaseRequest', request, deps.buyerKey);

  // Steps 6 to 8: release. The response carries the receipt and the provider's acknowledgement only.
  const released = (await expectOk('release', `${deps.vaultUrl}/release`, {
    mandate: view.mandate,
    quotes: PROVIDERS.map((p) => signedToWire('QuoteEnvelope', quotes[p].quote)),
    acceptance: signedToWire('OrderAcceptance', signedAcceptance),
    releaseRequest: signedToWire('ReleaseRequest', signedRequest),
    requestedFields: won.requiredFields,
    quoteFieldsSalt: won.quoteFieldsSalt,
  })) as { receipt: unknown; ack: unknown };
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
    decisionRationale: decision.rationale,
  };
  return { outcome: 'SETTLEABLE', winner, bankStatus: status.status, bundle };
}
