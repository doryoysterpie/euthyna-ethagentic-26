import {
  commitFieldSet,
  consideredQuotesRoot,
  deliveryId,
  invoiceFields,
  orderedTimestampPairs,
  outcomeCommit,
  sameAddress,
  type FieldName,
  type OrderTimestamps,
  type RecordDomain,
} from '@euthyna/shared';
import type { Hex } from 'viem';
import { parseStrictJson } from '../chain/strict-json.ts';
import { MAX_SECONDS } from '../clock.ts';
import type { Pinned } from '../config.ts';
import { digestOf, parseSigned, signedBy, type Signed } from '../records/wire.ts';

// What the buyer checks in each answer before it signs anything that relies on it, or reports a
// stage as passed. Each check is one the repository verifier makes on the finished order
// (packages/verifier/src/local.ts), applied as soon as the buyer holds the records it needs:
//   the mandate: the bank's signature, the order, the buyer it names, issuedAt and expiry at most
//     2^63 - 1, and the allowed-field opening;
//   each quote, chosen or not: its pinned provider's signature and signer, quotedAt and quoteExpiry at
//     most 2^63 - 1, the order, the mandate digest, the required-field opening and count, and
//     issuedAt <= quotedAt;
//   a release body, before it is stored and before it is sent: the signatures it carries, every
//     time it carries at most 2^63 - 1, the acceptance's order, mandate digest, selected quote, considered-quotes root, fee and payout,
//     the request's order, acceptance digest and requested-field commitment, their time order, and
//     every time bound the vault applies at reservation that the body alone decides (the request no
//     later than the quote's expiry or the mandate's);
//   the release: the selected provider's acknowledgement and the release service's receipt, every
//     digest link between them and the signed acceptance and request, and their time order;
//   the result: the selected provider's signature, the receipt link, the outcome opening, a
//     completed check, the fee, the pinned payout address and the time order;
//   the bank's answer to the result: the order and the status the verdict calls for.
// A failed check throws CheckFailure with the verifier's failure code and the subject.

export class CheckFailure extends Error {
  readonly code: string;
  readonly subject: string;
  constructor(code: string, subject: string) {
    super(`${code} ${subject}`);
    this.code = code;
    this.subject = subject;
  }
}

function check(ok: boolean, code: string, subject: string): void {
  if (!ok) throw new CheckFailure(code, subject);
}

function object(value: unknown, subject: string): Record<string, unknown> {
  check(typeof value === 'object' && value !== null && !Array.isArray(value), 'MALFORMED', subject);
  return value as Record<string, unknown>;
}

function names(value: unknown, subject: string): FieldName[] {
  check(
    Array.isArray(value) && value.every((n) => (invoiceFields as readonly unknown[]).includes(n)) && new Set(value).size === value.length,
    'MALFORMED',
    subject,
  );
  return value as FieldName[];
}

function salt(value: unknown, subject: string): Hex {
  check(typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value), 'MALFORMED', subject);
  return (value as string).toLowerCase() as Hex;
}

function signed<N extends Parameters<typeof parseSigned>[0]>(name: N, value: unknown, subject: string): Signed<N> {
  try {
    return parseSigned(name, value) as Signed<N>;
  } catch {
    throw new CheckFailure('MALFORMED', subject);
  }
}

/** A signed or stored time must fit what the vault's clock can read and its store can hold: at most 2^63 - 1. */
export function checkStorableTime(value: bigint, subject: string): void {
  check(value <= MAX_SECONDS, 'CLOCK_OUT_OF_RANGE', `${subject} <= 2^63 - 1`);
}

function times(t: Partial<OrderTimestamps>): void {
  for (const [a, b] of orderedTimestampPairs) {
    const left = t[a];
    const right = t[b];
    check(left === undefined || right === undefined || left <= right, 'TIME_ORDER', `${a} <= ${b}`);
  }
}

export interface MandateView {
  readonly wire: unknown;
  readonly mandate: Signed<'Mandate'>;
  readonly allowedFields: FieldName[];
  readonly digest: Hex;
}

export function checkMandate(domain: RecordDomain, pinned: Pinned, orderId: Hex, view: unknown): MandateView {
  const v = object(view, 'mandate view');
  const mandate = signed('Mandate', v.mandate, 'mandate');
  const allowedFields = names(v.allowedFields, 'mandate.allowedFields');
  const policySalt = salt(v.mandatePolicySalt, 'mandate.mandatePolicySalt');
  check(signedBy(domain, 'Mandate', mandate, pinned.bankAuthority), 'UNTRUSTED_AUTHORITY', 'mandate');
  check(mandate.message.orderId === orderId.toLowerCase(), 'LINK_MISMATCH', 'mandate.orderId');
  check(sameAddress(mandate.message.buyerAgent, pinned.buyerAgent), 'UNTRUSTED_AUTHORITY', 'mandate.buyerAgent');
  checkStorableTime(mandate.message.issuedAt, 'mandate.issuedAt');
  checkStorableTime(mandate.message.expiry, 'mandate.expiry');
  check(commitFieldSet(policySalt, allowedFields) === mandate.message.allowedFieldsCommit, 'OPENING_MISMATCH', 'mandate.allowedFieldsCommit');
  return { wire: v.mandate, mandate, allowedFields, digest: digestOf(domain, 'Mandate', mandate.message) };
}

export interface Quoted {
  readonly name: 'alpha' | 'beta';
  readonly quote: Signed<'QuoteEnvelope'>;
  readonly requiredFields: FieldName[];
  readonly quoteFieldsSalt: Hex;
}

export function checkQuote(domain: RecordDomain, pinned: Pinned, name: 'alpha' | 'beta', m: MandateView, answer: unknown): Quoted {
  const body = object(answer, `${name} answer`);
  const quote = signed('QuoteEnvelope', body.quote, name);
  const opening = object(body.opening, `${name} opening`);
  const requiredFields = names(opening.requiredFields, `${name}.requiredFields`);
  const quoteFieldsSalt = salt(opening.quoteFieldsSalt, `${name}.quoteFieldsSalt`);
  const q = quote.message;
  check(signedBy(domain, 'QuoteEnvelope', quote, pinned.providers[name].signer), 'UNTRUSTED_AUTHORITY', name);
  check(sameAddress(q.providerSigner, pinned.providers[name].signer), 'UNTRUSTED_AUTHORITY', `${name}.providerSigner`);
  checkStorableTime(q.quotedAt, `${name}.quotedAt`);
  checkStorableTime(q.quoteExpiry, `${name}.quoteExpiry`);
  check(q.orderId === m.mandate.message.orderId, 'LINK_MISMATCH', `${name}.orderId`);
  check(q.mandateHash === m.digest, 'LINK_MISMATCH', `${name}.mandateHash`);
  check(commitFieldSet(quoteFieldsSalt, requiredFields) === q.requiredFieldsCommit, 'OPENING_MISMATCH', `${name}.requiredFieldsCommit`);
  check(requiredFields.length === q.requiredFieldCount, 'OPENING_MISMATCH', `${name}.requiredFieldCount`);
  times({ issuedAt: m.mandate.message.issuedAt, quotedAt: q.quotedAt });
  return { name, quote, requiredFields, quoteFieldsSalt };
}

/** A checked quote the buyer may accept at `now`: within the cap, asking only allowed fields, paying the pinned address, not expired. */
export function eligible(pinned: Pinned, m: MandateView, q: Quoted, now: bigint): boolean {
  return (
    q.quote.message.fee <= m.mandate.message.maxFee &&
    q.requiredFields.every((n) => m.allowedFields.includes(n)) &&
    sameAddress(q.quote.message.payoutRecipient, pinned.providers[q.name].payout) &&
    now <= q.quote.message.quoteExpiry
  );
}

/** The signed records a release relies on, as the buyer sent them. */
export interface ReleaseContext {
  readonly winner: 'alpha' | 'beta';
  readonly mandate: Signed<'Mandate'>;
  readonly quote: Signed<'QuoteEnvelope'>;
  readonly acceptance: Signed<'OrderAcceptance'>;
  readonly request: Signed<'ReleaseRequest'>;
}

/**
 * Reads a release body, freshly signed or stored, into its context, and checks it as the verifier
 * checks the finished order: the signatures it carries, alpha's and beta's quotes in that order, every
 * link from the acceptance and the request to the mandate and the quotes, and the time order up to the
 * request. A body that fails is never stored and never sent.
 */
export function releaseContext(domain: RecordDomain, pinned: Pinned, winner: 'alpha' | 'beta', bodyText: string): ReleaseContext {
  let parsed: unknown;
  try {
    parsed = parseStrictJson(bodyText);
  } catch {
    throw new CheckFailure('MALFORMED', 'release body');
  }
  const body = object(parsed, 'release body');
  const mandate = signed('Mandate', body.mandate, 'mandate');
  const acceptance = signed('OrderAcceptance', body.acceptance, 'acceptance');
  const request = signed('ReleaseRequest', body.releaseRequest, 'releaseRequest');
  check(Array.isArray(body.quotes) && body.quotes.length === 2, 'MALFORMED', 'quotes');
  const quotes = (body.quotes as unknown[]).map((q, i) => signed('QuoteEnvelope', q, `quotes[${i}]`));
  const digests = quotes.map((q) => digestOf(domain, 'QuoteEnvelope', q.message));
  (['alpha', 'beta'] as const).forEach((name, i) => {
    check(signedBy(domain, 'QuoteEnvelope', quotes[i]!, pinned.providers[name].signer), 'UNTRUSTED_AUTHORITY', `quotes[${i}]`);
  });
  const quote = quotes[winner === 'alpha' ? 0 : 1]!;
  check(signedBy(domain, 'Mandate', mandate, pinned.bankAuthority), 'UNTRUSTED_AUTHORITY', 'mandate');
  check(signedBy(domain, 'OrderAcceptance', acceptance, pinned.buyerAgent), 'UNTRUSTED_AUTHORITY', 'acceptance');
  check(signedBy(domain, 'ReleaseRequest', request, pinned.buyerAgent), 'UNTRUSTED_AUTHORITY', 'releaseRequest');
  // Every time the body carries must be one the vault can read and store.
  checkStorableTime(mandate.message.issuedAt, 'mandate.issuedAt');
  checkStorableTime(mandate.message.expiry, 'mandate.expiry');
  quotes.forEach((x, i) => {
    checkStorableTime(x.message.quotedAt, `quotes[${i}].quotedAt`);
    checkStorableTime(x.message.quoteExpiry, `quotes[${i}].quoteExpiry`);
  });
  checkStorableTime(acceptance.message.acceptedAt, 'acceptance.acceptedAt');
  checkStorableTime(request.message.requestedAt, 'releaseRequest.requestedAt');
  const orderId = mandate.message.orderId;
  const mandateDigest = digestOf(domain, 'Mandate', mandate.message);
  const a = acceptance.message;
  const q = quote.message;
  const rq = request.message;
  for (const [subject, id] of [['acceptance.orderId', a.orderId], ['releaseRequest.orderId', rq.orderId], ['quotes[0].orderId', quotes[0]!.message.orderId], ['quotes[1].orderId', quotes[1]!.message.orderId]] as const) {
    check(id === orderId, 'LINK_MISMATCH', subject);
  }
  check(a.mandateHash === mandateDigest, 'LINK_MISMATCH', 'acceptance.mandateHash');
  check(quotes.every((x) => x.message.mandateHash === mandateDigest), 'LINK_MISMATCH', 'quotes.mandateHash');
  check(a.selectedQuoteHash === digests[winner === 'alpha' ? 0 : 1], 'NO_SELECTED_QUOTE', 'acceptance.selectedQuoteHash');
  check(a.consideredQuotesRoot === consideredQuotesRoot(digests), 'LINK_MISMATCH', 'acceptance.consideredQuotesRoot');
  check(a.agreedFee === q.fee, 'FEE_MISMATCH', 'acceptance.agreedFee');
  check(a.agreedFee <= mandate.message.maxFee, 'FEE_ABOVE_CAP', 'acceptance.agreedFee');
  check(sameAddress(a.payoutRecipient, q.payoutRecipient) && sameAddress(a.payoutRecipient, pinned.providers[winner].payout), 'RECIPIENT_MISMATCH', 'acceptance.payoutRecipient');
  check(rq.acceptanceHash === digestOf(domain, 'OrderAcceptance', a), 'LINK_MISMATCH', 'releaseRequest.acceptanceHash');
  check(rq.requestedFieldsCommit === q.requiredFieldsCommit, 'LINK_MISMATCH', 'releaseRequest.requestedFieldsCommit');
  times({ issuedAt: mandate.message.issuedAt, quotedAt: q.quotedAt, acceptedAt: a.acceptedAt, requestedAt: rq.requestedAt, quoteExpiry: q.quoteExpiry, expiry: mandate.message.expiry });
  // The vault reserves only at a time t it reads in MIN_SECONDS..MAX_SECONDS (src/clock.ts), with
  // requestedAt <= t <= quoteExpiry and t <= the mandate's expiry, so a body whose request is later
  // than either expiry can never be released. acceptedAt <= requestedAt (times()).
  check(rq.requestedAt <= q.quoteExpiry, 'QUOTE_EXPIRED', 'releaseRequest.requestedAt <= quoteExpiry');
  check(rq.requestedAt <= mandate.message.expiry, 'MANDATE_EXPIRED', 'releaseRequest.requestedAt <= expiry');
  return { winner, mandate, quote, acceptance, request };
}

export interface CheckedRelease {
  readonly receipt: Signed<'ReleaseReceipt'>;
  readonly ack: Signed<'DeliveryAck'>;
  readonly receiptDigest: Hex;
}

export function checkRelease(domain: RecordDomain, pinned: Pinned, c: ReleaseContext, answer: unknown): CheckedRelease {
  const body = object(answer, 'release answer');
  const receipt = signed('ReleaseReceipt', body.receipt, 'releaseReceipt');
  const ack = signed('DeliveryAck', body.ack, 'deliveryAck');
  const orderId = c.mandate.message.orderId;
  const requestDigest = digestOf(domain, 'ReleaseRequest', c.request.message);
  const ackDigest = digestOf(domain, 'DeliveryAck', ack.message);
  const delivery = deliveryId(orderId, requestDigest);
  const fields = c.quote.message.requiredFieldsCommit;
  check(signedBy(domain, 'DeliveryAck', ack, pinned.providers[c.winner].signer), 'UNTRUSTED_AUTHORITY', 'deliveryAck');
  check(signedBy(domain, 'ReleaseReceipt', receipt, pinned.releaseAuthority), 'UNTRUSTED_AUTHORITY', 'releaseReceipt');
  const a = ack.message;
  const r = receipt.message;
  check(a.orderId === orderId, 'LINK_MISMATCH', 'deliveryAck.orderId');
  check(a.deliveryId === delivery, 'LINK_MISMATCH', 'deliveryAck.deliveryId');
  check(a.releaseRequestHash === requestDigest, 'LINK_MISMATCH', 'deliveryAck.releaseRequestHash');
  check(a.releasedFieldsCommit === fields, 'LINK_MISMATCH', 'deliveryAck.releasedFieldsCommit');
  check(a.recordCommitment === c.mandate.message.recordCommitment, 'LINK_MISMATCH', 'deliveryAck.recordCommitment');
  check(r.orderId === orderId, 'LINK_MISMATCH', 'receipt.orderId');
  check(r.acceptanceHash === digestOf(domain, 'OrderAcceptance', c.acceptance.message), 'LINK_MISMATCH', 'receipt.acceptanceHash');
  check(r.releaseRequestHash === requestDigest, 'LINK_MISMATCH', 'receipt.releaseRequestHash');
  check(r.deliveryId === delivery, 'LINK_MISMATCH', 'receipt.deliveryId');
  check(r.deliveryAckHash === ackDigest, 'LINK_MISMATCH', 'receipt.deliveryAckHash');
  check(r.releasedFieldsCommit === fields, 'LINK_MISMATCH', 'receipt.releasedFieldsCommit');
  times({
    issuedAt: c.mandate.message.issuedAt,
    expiry: c.mandate.message.expiry,
    quotedAt: c.quote.message.quotedAt,
    quoteExpiry: c.quote.message.quoteExpiry,
    acceptedAt: c.acceptance.message.acceptedAt,
    requestedAt: c.request.message.requestedAt,
    authorizedAt: r.authorizedAt,
    ackedAt: a.ackedAt,
    releasedAt: r.releasedAt,
  });
  return { receipt, ack, receiptDigest: digestOf(domain, 'ReleaseReceipt', r) };
}

/** The bank-side status each verdict calls for. */
export const BANK_STATUS_FOR_VERDICT = { 1: 'CHECK_MATCHED', 2: 'HOLD_FOR_MANUAL_CALLBACK' } as const;

/** The bank's answer to a forwarded result: this order, and the status the opened verdict calls for. */
export function checkBankStatus(orderId: Hex, verdictCode: 1 | 2, answer: unknown): string {
  const body = object(answer, 'bank answer');
  check(typeof body.orderId === 'string' && body.orderId.toLowerCase() === orderId.toLowerCase(), 'LINK_MISMATCH', 'bank.orderId');
  check(body.status === BANK_STATUS_FOR_VERDICT[verdictCode], 'STATUS_MISMATCH', 'bank.status');
  return body.status as string;
}

export function checkResult(domain: RecordDomain, pinned: Pinned, c: ReleaseContext, released: CheckedRelease, answer: unknown): void {
  const body = object(answer, 'verify answer');
  const result = signed('VerificationResult', body.result, 'result');
  const opening = object(body.opening, 'result opening');
  const outcomeSalt = salt(opening.resultOutcomeSalt, 'openings.result.resultOutcomeSalt');
  const verdict = opening.verdictCode;
  const m = result.message;
  const orderId = c.mandate.message.orderId;
  check(signedBy(domain, 'VerificationResult', result, pinned.providers[c.winner].signer), 'UNTRUSTED_AUTHORITY', 'result');
  check(m.orderId === orderId, 'LINK_MISMATCH', 'result.orderId');
  check(m.releaseReceiptHash === released.receiptDigest, 'LINK_MISMATCH', 'result.releaseReceiptHash');
  check(verdict === 1 || verdict === 2, 'BAD_VERDICT', 'openings.result.verdictCode');
  check(outcomeCommit(orderId, outcomeSalt, verdict as 1 | 2) === m.outcomeCommit, 'OPENING_MISMATCH', 'result.outcomeCommit');
  check(m.checkCompleted, 'CHECK_INCOMPLETE', 'result.checkCompleted');
  check(m.invoicedFee === c.acceptance.message.agreedFee, 'FEE_MISMATCH', 'result.invoicedFee');
  check(m.invoicedFee <= c.mandate.message.maxFee, 'FEE_ABOVE_CAP', 'result.invoicedFee');
  check(sameAddress(m.payoutRecipient, pinned.providers[c.winner].payout), 'RECIPIENT_MISMATCH', 'result.payoutRecipient');
  times({ releasedAt: released.receipt.message.releasedAt, completedAt: m.completedAt });
  // SettlementVault settles only in a block with completedAt <= block.timestamp <= the mandate's
  // expiry, so a result completed after the expiry can never be settled.
  check(m.completedAt <= c.mandate.message.expiry, 'MANDATE_EXPIRED', 'result.completedAt <= expiry');
}
