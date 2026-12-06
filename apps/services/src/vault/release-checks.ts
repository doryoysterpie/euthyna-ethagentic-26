import type { DatabaseSync } from 'node:sqlite';
import { commitFieldSet, consideredQuotesRoot, deliveryId as deliveryIdOf, sameAddress, strictAddress, type FieldName, type RecordDomain } from '@euthyna/shared';
import type { Hex } from 'viem';
import type { Pinned } from '../config.ts';
import { isFieldName } from '../records/leaves.ts';
import { digestOf, parseSigned, signedBy, WireError, type Signed } from '../records/wire.ts';
import { readOrder, type StoredOrder } from './orders.ts';
import { recipientMatches } from './routes.ts';

// The request checks for POST /release. They read no clock, write no state and send nothing,
// and run in this order on every call, first attempt or retry. Fields in the request body other
// than the ones parsed here (an allowlist, a delivery address) are never read. Each check that
// packages/verifier/src/local.ts makes on these records is made here too, so the bank reserves
// nothing that the repository verifier would reject.

export type CheckCode =
  | 'MALFORMED_REQUEST'
  | 'BAD_SIGNATURE'
  | 'UNKNOWN_MANDATE'
  | 'BINDING_MISMATCH'
  | 'OPENING_MISMATCH'
  | 'FIELD_NOT_PERMITTED'
  | 'FIELD_SET_MISMATCH'
  | 'FEE_MISMATCH'
  | 'RECIPIENT_MISMATCH'
  | 'TIMESTAMP_ORDER'
  | 'QUOTE_EXPIRED';

export interface Refusal {
  readonly ok: false;
  readonly status: 400 | 401 | 403;
  readonly code: CheckCode;
}

export interface ReleaseBody {
  readonly mandate: Signed<'Mandate'>;
  readonly quotes: readonly Signed<'QuoteEnvelope'>[];
  readonly acceptance: Signed<'OrderAcceptance'>;
  readonly releaseRequest: Signed<'ReleaseRequest'>;
  readonly requestedFields: readonly string[];
  readonly quoteFieldsSalt: Hex;
}

export interface CheckedRelease {
  readonly ok: true;
  readonly order: StoredOrder;
  readonly winning: Signed<'QuoteEnvelope'>;
  readonly acceptanceHash: Hex;
  readonly releaseRequestHash: Hex;
  readonly names: readonly FieldName[];
  readonly deliveryId: Hex;
  readonly body: ReleaseBody;
}

export interface CheckContext {
  readonly db: DatabaseSync;
  readonly domain: RecordDomain;
  readonly pinned: Pinned;
}

const refuse = (status: Refusal['status'], code: CheckCode): Refusal => ({ ok: false, status, code });

export function parseReleaseBody(raw: unknown): ReleaseBody {
  if (typeof raw !== 'object' || raw === null) throw new WireError('body must be an object');
  const b = raw as Record<string, unknown>;
  if (!Array.isArray(b.quotes) || b.quotes.length === 0) throw new WireError('quotes must be a non-empty list');
  if (!Array.isArray(b.requestedFields) || !b.requestedFields.every((n) => typeof n === 'string')) {
    throw new WireError('requestedFields must be a list of strings');
  }
  if (typeof b.quoteFieldsSalt !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(b.quoteFieldsSalt)) {
    throw new WireError('quoteFieldsSalt must be bytes32');
  }
  return {
    mandate: parseSigned('Mandate', b.mandate),
    quotes: b.quotes.map((q) => parseSigned('QuoteEnvelope', q)),
    acceptance: parseSigned('OrderAcceptance', b.acceptance),
    releaseRequest: parseSigned('ReleaseRequest', b.releaseRequest),
    requestedFields: b.requestedFields as string[],
    quoteFieldsSalt: b.quoteFieldsSalt.toLowerCase() as Hex,
  };
}

/** The signers in checksummed form, sorted and joined; undefined when the one strict reader refuses any. */
function signerSet(signers: readonly unknown[]): string | undefined {
  try {
    return signers.map((s) => strictAddress(s, 'signer')).sort().join();
  } catch {
    return undefined;
  }
}

export function checkRelease(ctx: CheckContext, raw: unknown): CheckedRelease | Refusal {
  let body: ReleaseBody;
  try {
    body = parseReleaseBody(raw);
  } catch {
    return refuse(400, 'MALFORMED_REQUEST');
  }
  const { domain } = ctx;
  const mandate = body.mandate.message;
  const acceptance = body.acceptance.message;
  const request = body.releaseRequest.message;
  const winning = body.quotes.find((q) => digestOf(domain, 'QuoteEnvelope', q.message) === acceptance.selectedQuoteHash);

  // a. signatures
  if (
    !signedBy(domain, 'Mandate', body.mandate, ctx.pinned.bankAuthority) ||
    !signedBy(domain, 'OrderAcceptance', body.acceptance, mandate.buyerAgent) ||
    !signedBy(domain, 'ReleaseRequest', body.releaseRequest, mandate.buyerAgent) ||
    !body.quotes.every((q) => signedBy(domain, 'QuoteEnvelope', q, q.message.providerSigner))
  ) {
    return refuse(401, 'BAD_SIGNATURE');
  }

  // b. the presented Mandate is the one stored for this order at creation
  const mandateHash = digestOf(domain, 'Mandate', mandate);
  const order = readOrder(ctx.db, mandate.orderId);
  if (order === undefined || order.mandateHash !== mandateHash) return refuse(403, 'UNKNOWN_MANDATE');

  // c. bindings: every submitted quote, the winning one and each losing one, is for this order
  // and this mandate; the quotes are one from each pinned provider, and they are the quotes the
  // acceptance says were considered
  const acceptanceHash = digestOf(domain, 'OrderAcceptance', acceptance);
  const pinnedSigners = signerSet(Object.values(ctx.pinned.providers).map((p) => p.signer));
  const quoteSigners = signerSet(body.quotes.map((q) => q.message.providerSigner));
  const quoteHashes = body.quotes.map((q) => digestOf(domain, 'QuoteEnvelope', q.message));
  if (
    !sameAddress(mandate.buyerAgent, ctx.pinned.buyerAgent) ||
    winning === undefined ||
    quoteSigners === undefined ||
    quoteSigners !== pinnedSigners ||
    consideredQuotesRoot(quoteHashes) !== acceptance.consideredQuotesRoot ||
    ![...body.quotes.map((q) => q.message.orderId), acceptance.orderId, request.orderId].every((id) => id === mandate.orderId) ||
    !body.quotes.every((q) => q.message.mandateHash === mandateHash) ||
    acceptance.mandateHash !== mandateHash ||
    request.acceptanceHash !== acceptanceHash
  ) {
    return refuse(403, 'BINDING_MISMATCH');
  }
  const quote = winning.message;

  // d. field names: the opening, the stored allowlist, the winning quote's field set
  const names = body.requestedFields;
  if (!names.every(isFieldName) || new Set(names).size !== names.length || commitFieldSet(body.quoteFieldsSalt, names) !== request.requestedFieldsCommit) {
    return refuse(403, 'OPENING_MISMATCH');
  }
  if (!names.every((n) => order.allowedFields.includes(n))) return refuse(403, 'FIELD_NOT_PERMITTED');
  if (request.requestedFieldsCommit !== quote.requiredFieldsCommit || names.length !== quote.requiredFieldCount) {
    return refuse(403, 'FIELD_SET_MISMATCH');
  }

  // e. fee and recipient
  if (acceptance.agreedFee !== quote.fee || quote.fee > mandate.maxFee) return refuse(403, 'FEE_MISMATCH');
  if (!recipientMatches(ctx.db, quote.providerSigner, quote.payoutRecipient, acceptance.payoutRecipient)) {
    return refuse(403, 'RECIPIENT_MISMATCH');
  }

  // f. signed times, against each other only
  if (!(mandate.issuedAt <= quote.quotedAt && quote.quotedAt <= acceptance.acceptedAt && acceptance.acceptedAt <= request.requestedAt)) {
    return refuse(403, 'TIMESTAMP_ORDER');
  }
  if (acceptance.acceptedAt > quote.quoteExpiry) return refuse(403, 'QUOTE_EXPIRED');

  const releaseRequestHash = digestOf(domain, 'ReleaseRequest', request);
  return {
    ok: true,
    order,
    winning,
    acceptanceHash,
    releaseRequestHash,
    names: [...names],
    deliveryId: deliveryIdOf(mandate.orderId, releaseRequestHash),
    body,
  };
}
