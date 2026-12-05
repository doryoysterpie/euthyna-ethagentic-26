import {
  commitFieldSet,
  consideredQuotesRoot,
  type FieldName,
  type OrderAcceptance,
  type RecordDomain,
  type ReleaseRequest,
} from '@euthyna/shared';
import type { DatabaseSync } from 'node:sqlite';
import type { Hex } from 'viem';
import { parseStrictJson } from '../chain/strict-json.ts';
import type { Clock } from '../clock.ts';
import type { Pinned } from '../config.ts';
import { digestOf, parseSigned, signedToWire, signRecord } from '../records/wire.ts';
import { checkBankStatus, checkMandate, checkQuote, checkRelease, checkResult, checkStorableTime, eligible, releaseContext, type Quoted } from './checks.ts';
import { readStoredRelease, storeRelease } from './release-store.ts';
import { decideWithModel, fallbackBadge, fallbackCauses, type ModelOutcome, type QuoteProposer } from './model.ts';
import { chooseQuote, type Decision } from './rule.ts';

// The buyer's side of one order: fetch the mandate, collect a quote from each provider, choose by
// the rule, sign the acceptance and the release request, release, verify with the winner, forward
// the result to the bank, and assemble the audit bundle from the eight signed records and the
// metadata openings. Every answer passes its check in checks.ts before the run relies on it; a
// failed check throws CheckFailure and the run goes no further. The buyer never receives a field
// value or a field value salt, so the bundle cannot hold one. Before its first POST /release the
// buyer checks the body it signed (releaseContext: every link and the time order, so a buyer clock
// behind a quote's quotedAt stores nothing), then stores the exact body and the context it needs to
// finish (both quote openings and the rationale); a run for an order with a stored body checks it
// again, sends those bytes and asks for no new quote, so a restart is a retry, not a competing
// acceptance. A body stored without its context (scripts/smoke-release.ts stores one) is refused,
// and nothing is sent. The body is checked against every time bound the vault applies that the body
// alone decides before it is stored; a stored body the vault refuses as expired stops the run with
// STORED_BODY_UNUSABLE, and is not sent again by that run. A refusal is printed with its HTTP status
// and a code from KNOWN_REFUSAL_CODES, or UNKNOWN. The bank's answer to the result must name the order and the status the
// verdict calls for.

export type ProviderName = 'alpha' | 'beta';
export const PROVIDERS: readonly ProviderName[] = ['alpha', 'beta'];

export interface BuyerDeps {
  readonly domain: RecordDomain;
  readonly clock: Clock;
  readonly pinned: Pinned;
  readonly buyerKey: Hex;
  /** Signs the buyer's acceptance and release request with buyerKey; signRecord unless a test counts its calls. */
  readonly sign?: typeof signRecord;
  readonly vaultUrl: string;
  readonly providerUrls: Readonly<Record<ProviderName, string>>;
  /** The buyer's own store (release-store.ts). */
  readonly store: DatabaseSync;
  readonly proposer?: QuoteProposer;
  readonly modelTimeoutMs?: number;
  readonly log?: (line: string) => void;
}

type Opening = { requiredFields: FieldName[]; quoteFieldsSalt: Hex };

/** Stored with the release body: what the run needs after a restart without asking for new quotes. */
interface StoredContext {
  winner: ProviderName;
  openings: Record<ProviderName, Opening>;
  decisionRationale: string;
  decision?: DecisionSource;
}

interface DecisionSource {
  source: 'model' | 'rule';
  model?: ModelOutcome;
  detail?: string;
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
) & { responses?: string[]; decision: DecisionSource };

export class BuyerError extends Error {}

/**
 * A stored body that can never be released: the vault refused it as past the quote's or the
 * mandate's expiry, which no later attempt can undo because the stored bytes are fixed. The run stops
 * with this name and sends nothing more; the order is then abandoned or quoted again.
 */
export class StoredBodyUnusable extends BuyerError {
  readonly code = 'STORED_BODY_UNUSABLE';
  readonly reason: 'QUOTE_EXPIRED' | 'MANDATE_EXPIRED';
  constructor(reason: 'QUOTE_EXPIRED' | 'MANDATE_EXPIRED') {
    super(`release: STORED_BODY_UNUSABLE ${reason}`);
    this.reason = reason;
  }
}

/** The refusal codes the vault, the providers and the bank answer with. Any other code is printed as UNKNOWN. */
export const KNOWN_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'ACK_LOOKUP_FAILED', 'AGREED_FEE_UNKNOWN', 'BAD_ACK', 'BAD_SIGNATURE', 'BINDING_MISMATCH', 'CHECK_FIELDS_MISSING',
  'CHECK_INCOMPLETE', 'CLOCK_OUT_OF_RANGE', 'FEE_MISMATCH', 'FIELD_NOT_PERMITTED', 'FIELD_SET_MISMATCH',
  'INVALID_QUOTE_POLICY', 'LEAF_MISMATCH', 'MALFORMED_REQUEST', 'MANDATE_EXPIRED', 'NOT_OUR_QUOTE', 'NO_DELIVERY',
  'NO_QUOTE_POLICY', 'NO_RECEIPT', 'OPENING_MISMATCH', 'ORDER_RESERVED', 'PROVIDER_REFUSED', 'PROVIDER_UNREACHABLE',
  'QUOTE_EXPIRED', 'QUOTE_MISSING', 'RECIPIENT_MISMATCH', 'ROOT_MISMATCH', 'TIMESTAMP_ORDER', 'UNKNOWN_MANDATE',
  'UNKNOWN_ORDER',
]);

async function readAnswer(url: string, text?: string, responses?: string[]): Promise<{ status: number; json: unknown }> {
  const init: RequestInit = text === undefined ? {} : { method: 'POST', body: text, headers: { 'content-type': 'application/json' } };
  const res = await fetch(url, init);
  const answer = await res.text();
  responses?.push(answer);
  let json: unknown = null;
  try {
    json = answer === '' ? null : parseStrictJson(answer);
  } catch {
    // An answer that is not JSON is read as no answer; the check or the refusal that follows names it without quoting it.
  }
  return { status: res.status, json };
}

/** The answer's code when it is one of KNOWN_REFUSAL_CODES; UNKNOWN for any other code; undefined when there is none. */
function refusalCode(res: { json: unknown }): string | undefined {
  const json = res.json;
  if (typeof json !== 'object' || json === null || !('code' in json)) return undefined;
  const code = (json as { code: unknown }).code;
  return typeof code === 'string' && KNOWN_REFUSAL_CODES.has(code) ? code : 'UNKNOWN';
}

/** A refusal named by its status and its code from the fixed set; nothing else from the answer. */
function refusal(step: string, res: { status: number; json: unknown }): BuyerError {
  const code = refusalCode(res);
  return new BuyerError(`${step}: HTTP ${res.status}${code === undefined ? '' : ` ${code}`}`);
}

export async function runOrder(deps: BuyerDeps, orderId: Hex, options: RunOptions = {}): Promise<BuyerOutcome> {
  const { domain, pinned } = deps;
  const responses = options.keepResponses === true ? [] as string[] : undefined;
  const send = (url: string, text?: string) => readAnswer(url, text, responses);
  const call = (url: string, body?: unknown) => send(url, body === undefined ? undefined : JSON.stringify(body));
  const expectOk = async (step: string, url: string, body?: unknown) => {
    const res = await call(url, body);
    if (res.status !== 200) throw refusal(step, res);
    return res.json as Record<string, unknown>;
  };
  const outboundCount = async () => {
    const count = (await expectOk('outbound count', `${deps.vaultUrl}/ops/outbound-count`))?.count;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new BuyerError('outbound count: invalid counter');
    return count;
  };
  const kept = responses === undefined ? {} : { responses };

  // Step 2: the signed mandate and its policy opening.
  const view = await expectOk('mandate', `${deps.vaultUrl}/orders/${orderId}/mandate`);
  const m = checkMandate(domain, pinned, orderId, view);
  const mandatePolicySalt = view.mandatePolicySalt as Hex;

  // Steps 3 to 5 run only when no release body is stored for this order.
  let firstRefusal: Refusal | undefined;
  if (readStoredRelease(deps.store, orderId) === undefined) {
    // Step 3: one quote from each provider, each checked against its pinned signer and this mandate.
    const outboundBeforeQuotes = await outboundCount();
    const fresh = {} as Record<ProviderName, Quoted>;
    for (const name of PROVIDERS) {
      fresh[name] = checkQuote(domain, pinned, name, m, await expectOk(`quote from ${name}`, `${deps.providerUrls[name]}/quote`, { mandate: m.wire }));
    }

    // Step 4: a quote that is not eligible because it pays an address other than its pinned payout,
    // or has expired, is set aside; the rule picks the lowest-fee compliant quote among the rest,
    // and states why it rejects one over the fee cap or asking a field the mandate does not allow.
    const terms = { maxFee: m.mandate.message.maxFee, allowedFields: m.allowedFields };
    const presented = PROVIDERS.map((provider) => ({
      provider, quoteHash: digestOf(domain, 'QuoteEnvelope', fresh[provider].quote.message),
      fee: fresh[provider].quote.message.fee, requiredFields: fresh[provider].requiredFields,
    }));
    const setAside: string[] = [];
    function available() {
      const now = deps.clock.nowSeconds();
      setAside.length = 0;
      return presented.filter(({ provider }) => {
        if (eligible(pinned, m, fresh[provider], now)) return true;
        const q = fresh[provider].quote.message;
        if (q.payoutRecipient !== pinned.providers[provider].payout) setAside.push(`${provider}: rejected, payout address is not the pinned one`);
        else if (now > q.quoteExpiry) setAside.push(`${provider}: rejected, quote expired`);
        else return true;
        return false;
      });
    }

    let decision: Decision<ProviderName>;
    let source: DecisionSource = { source: 'rule' };
    if (deps.proposer) {
      const d = await decideWithModel(deps.proposer, { orderId, ...terms, quotes: presented }, deps.modelTimeoutMs, available);
      decision = d;
      source = { source: d.source, model: d.model, ...(d.detail === undefined ? {} : { detail: d.detail }) };
      if (d.model !== 'used') (deps.log ?? console.error)(fallbackBadge(d.model));
    } else {
      decision = chooseQuote(terms, available());
    }
    const causes = source.model && source.model !== 'used' ? [`fallback: ${fallbackCauses[source.model]}`] : [];
    const decisionRationale = [...setAside, ...causes, decision.rationale].join('; ');
    if (decision.winner === undefined) {
      // Nothing is accepted or released; the outbound counter is read on either side to show it.
      return { outcome: 'NO_ELIGIBLE_PROVIDER', decisionRationale, decision: source, outboundBefore: outboundBeforeQuotes, outboundAfter: await outboundCount(), ...kept };
    }
    const chosen = decision.winner.provider;
    const won = fresh[chosen];

    // Step 5: sign the acceptance and the release request.
    const acceptance: OrderAcceptance = {
      orderId: m.mandate.message.orderId,
      mandateHash: m.digest,
      selectedQuoteHash: digestOf(domain, 'QuoteEnvelope', won.quote.message),
      consideredQuotesRoot: consideredQuotesRoot(PROVIDERS.map((p) => digestOf(domain, 'QuoteEnvelope', fresh[p].quote.message))),
      agreedFee: won.quote.message.fee,
      payoutRecipient: won.quote.message.payoutRecipient,
      acceptedAt: deps.clock.nowSeconds(),
    };
    checkStorableTime(acceptance.acceptedAt, 'acceptance.acceptedAt');
    const sign = deps.sign ?? signRecord;
    const releaseBody = (fields: readonly FieldName[]) => {
      const request: ReleaseRequest = {
        orderId: m.mandate.message.orderId,
        acceptanceHash: digestOf(domain, 'OrderAcceptance', acceptance),
        requestedFieldsCommit: commitFieldSet(won.quoteFieldsSalt, fields),
        requestedAt: deps.clock.nowSeconds(),
      };
      checkStorableTime(request.requestedAt, 'releaseRequest.requestedAt');
      return {
        mandate: m.wire,
        quotes: PROVIDERS.map((p) => signedToWire('QuoteEnvelope', fresh[p].quote)),
        acceptance: signedToWire('OrderAcceptance', sign(domain, 'OrderAcceptance', acceptance, deps.buyerKey)),
        releaseRequest: signedToWire('ReleaseRequest', sign(domain, 'ReleaseRequest', request, deps.buyerKey)),
        requestedFields: fields,
        quoteFieldsSalt: won.quoteFieldsSalt,
      };
    };

    // A first request for fields the mandate does not allow, when asked for: it must be refused.
    if (options.firstRequestFields !== undefined) {
      const outboundBefore = await outboundCount();
      const res = await call(`${deps.vaultUrl}/release`, releaseBody(options.firstRequestFields));
      const code = (res.json as { code?: unknown } | null)?.code;
      if (res.status !== 403 || code !== 'FIELD_NOT_PERMITTED') throw refusal('first release', res);
      const outboundAfter = await outboundCount();
      if (outboundAfter !== outboundBefore) throw new BuyerError('first release: outbound count changed');
      firstRefusal = { fields: options.firstRequestFields, status: res.status, code, outboundBefore, outboundAfter };
    }

    // The compliant body is stored, with its context, before it is sent.
    const body = JSON.stringify(releaseBody(won.requiredFields));
    const context: StoredContext = {
      winner: chosen, decision: source,
      openings: { alpha: { requiredFields: fresh.alpha.requiredFields, quoteFieldsSalt: fresh.alpha.quoteFieldsSalt }, beta: { requiredFields: fresh.beta.requiredFields, quoteFieldsSalt: fresh.beta.quoteFieldsSalt } },
      decisionRationale,
    };
    releaseContext(domain, pinned, chosen, body);
    storeRelease(deps.store, orderId, { provider: chosen, body, context: JSON.stringify(context) });
  }

  // From here the run works from the stored body, on a first run and after a restart alike.
  const stored = readStoredRelease(deps.store, orderId)!;
  if (stored.context === undefined) throw new BuyerError('release: a body is stored for this order without its context');
  const context = parseStrictJson(stored.context) as StoredContext;
  if (stored.provider !== context.winner) throw new BuyerError('release: the stored provider and context disagree');
  const ctx = releaseContext(domain, pinned, context.winner, stored.body);
  if (digestOf(domain, 'Mandate', ctx.mandate.message) !== m.digest) throw new BuyerError('release: the stored body is for another mandate');
  const sent = parseStrictJson(stored.body) as { quotes: unknown[] };
  const quotes = {} as Record<ProviderName, Quoted>;
  PROVIDERS.forEach((name, i) => {
    quotes[name] = checkQuote(domain, pinned, name, m, { quote: sent.quotes[i], opening: context.openings[name] });
  });

  // Steps 6 to 8: release, sending the stored bytes. The response carries the receipt and the provider's acknowledgement only.
  const releaseRes = await send(`${deps.vaultUrl}/release`, stored.body);
  if (releaseRes.status !== 200) {
    const code = refusalCode(releaseRes);
    if (releaseRes.status === 403 && (code === 'QUOTE_EXPIRED' || code === 'MANDATE_EXPIRED')) throw new StoredBodyUnusable(code);
    throw refusal('release', releaseRes);
  }
  const released = checkRelease(domain, pinned, ctx, releaseRes.json);

  // Step 9: the winner runs the check and signs the result.
  const verified = await expectOk('verify', `${deps.providerUrls[ctx.winner]}/verify`, { receipt: signedToWire('ReleaseReceipt', released.receipt) });
  checkResult(domain, pinned, ctx, released, verified);
  const result = parseSigned('VerificationResult', verified.result);
  const opening = verified.opening as { verdictCode: number; resultOutcomeSalt: Hex };

  // Step 10: forward the result and its opening to the bank, which records the bank-side status.
  const bankStatus = checkBankStatus(orderId, opening.verdictCode as 1 | 2, await expectOk('result', `${deps.vaultUrl}/orders/${orderId}/result`, { result: verified.result, opening: verified.opening }));

  // Step 12: the audit bundle.
  const decision: DecisionSource = context.decision ?? { source: 'rule' };
  const bundle: WireAuditBundle = {
    records: {
      mandate: signedToWire('Mandate', m.mandate),
      alpha: signedToWire('QuoteEnvelope', quotes.alpha.quote),
      beta: signedToWire('QuoteEnvelope', quotes.beta.quote),
      acceptance: signedToWire('OrderAcceptance', ctx.acceptance),
      releaseRequest: signedToWire('ReleaseRequest', ctx.request),
      deliveryAck: signedToWire('DeliveryAck', released.ack),
      releaseReceipt: signedToWire('ReleaseReceipt', released.receipt),
      result: signedToWire('VerificationResult', result),
    },
    openings: {
      mandate: { allowedNames: m.allowedFields, mandatePolicySalt },
      alpha: { requiredNames: quotes.alpha.requiredFields, quoteFieldsSalt: quotes.alpha.quoteFieldsSalt },
      beta: { requiredNames: quotes.beta.requiredFields, quoteFieldsSalt: quotes.beta.quoteFieldsSalt },
      result: { verdictCode: opening.verdictCode, resultOutcomeSalt: opening.resultOutcomeSalt },
    },
    domain: { name: domain.name, version: domain.version, chainId: Number(domain.chainId), verifyingContract: domain.verifyingContract },
    decisionRationale: decision.source + ': ' + context.decisionRationale,
  };
  return { outcome: 'SETTLEABLE', winner: ctx.winner, bankStatus, bundle, decision, ...(firstRefusal ? { refusal: firstRefusal } : {}), ...kept };
}
