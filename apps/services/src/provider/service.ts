import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  commitFieldSet,
  deliveryId as deliveryIdOf,
  invoiceFields,
  MATCH,
  MISMATCH,
  outcomeCommit,
  sameAddress,
  type DeliveryAck,
  type FieldName,
  type QuoteEnvelope,
  type RecordDomain,
  type VerificationResult,
} from '@euthyna/shared';
import { bytesToHex, type Hex } from 'viem';
import { ClockOutOfRange, readClock, withinSeconds, type Clock } from '../clock.ts';
import type { Pinned, ProviderIdentity } from '../config.ts';
import { commitmentFromLeaves, leafFor } from '../records/leaves.ts';
import { digestOf, parseSigned, signedBy, signedToWire, signRecord, WireError } from '../records/wire.ts';
import { pairMatches } from './directory.ts';
import { parseFields, parseQuotePolicy, type QuotePolicy } from './parsers.ts';
import {
  findOrCreateDelivery,
  findOrCreateResult,
  readDelivery,
  readQuote,
  readQuotePolicy,
  saveQuote,
  writeQuotePolicy,
} from './store.ts';

// ProviderService, the same code for alpha and beta: /quote, /deliver and /verify. Every answer that
// carries a stored record is written from the record as the store's parsers read it (store.ts).

export { CHECK_INPUTS, parseQuotePolicy, type QuotePolicy } from './parsers.ts';

export interface ProviderServiceDeps {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly domain: RecordDomain;
  readonly pinned: Pinned;
  readonly identity: ProviderIdentity;
  readonly signerKey: Hex;
}

export interface HttpResult {
  readonly status: number;
  readonly body: string;
}

class Refused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const json = (status: number, value: unknown): HttpResult => ({ status, body: JSON.stringify(value) });

/** Reads the clock inside a write transaction; out of range, the transaction rolls back with 503 CLOCK_OUT_OF_RANGE. */
function clockOrRefuse(clock: Clock): bigint {
  try {
    return readClock(clock);
  } catch (err) {
    if (err instanceof ClockOutOfRange) throw new Refused(503, 'CLOCK_OUT_OF_RANGE');
    throw err;
  }
}
const random32 = (): Hex => bytesToHex(randomBytes(32));


/**
 * Replaces the runtime quote policy after validating it at `now` (default: the wall clock); the next
 * /quote uses it. A refused policy throws and leaves the stored policy as it was.
 */
export function setQuotePolicy(db: DatabaseSync, raw: unknown, now: bigint = BigInt(Math.floor(Date.now() / 1000))): void {
  parseQuotePolicy(raw, now);
  writeQuotePolicy(db, raw);
}

function bodyOf(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new WireError('body must be an object');
  return raw as Record<string, unknown>;
}

export function handleQuote(deps: ProviderServiceDeps, raw: unknown): HttpResult {
  let mandate;
  try {
    mandate = parseSigned('Mandate', bodyOf(raw).mandate);
  } catch {
    return json(400, { code: 'MALFORMED_REQUEST' });
  }
  if (!signedBy(deps.domain, 'Mandate', mandate, deps.pinned.bankAuthority)) return json(401, { code: 'BAD_SIGNATURE' });
  if (!sameAddress(mandate.message.buyerAgent, deps.pinned.buyerAgent)) return json(403, { code: 'BINDING_MISMATCH' });
  const stored = readQuotePolicy<unknown>(deps.db);
  if (stored === undefined) return json(503, { code: 'NO_QUOTE_POLICY' });
  let now: bigint;
  try {
    now = readClock(deps.clock);
  } catch (err) {
    if (err instanceof ClockOutOfRange) return json(503, { code: 'CLOCK_OUT_OF_RANGE' });
    throw err;
  }
  if (now < mandate.message.issuedAt) return json(403, { code: 'TIMESTAMP_ORDER' });
  let policy: QuotePolicy;
  try {
    policy = parseQuotePolicy(stored, now);
  } catch {
    return json(503, { code: 'INVALID_QUOTE_POLICY' });
  }

  const quoteFieldsSalt = random32();
  const message: QuoteEnvelope = {
    orderId: mandate.message.orderId,
    mandateHash: digestOf(deps.domain, 'Mandate', mandate.message),
    providerSigner: deps.identity.signer,
    payoutRecipient: deps.identity.payout,
    fee: policy.fee,
    requiredFieldsCommit: commitFieldSet(quoteFieldsSalt, policy.requiredFields),
    requiredFieldCount: policy.requiredFields.length,
    quotedAt: now,
    quoteExpiry: now + policy.quoteTtlSeconds,
  };
  const quote = signRecord(deps.domain, 'QuoteEnvelope', message, deps.signerKey);
  const opening = { requiredFields: policy.requiredFields, quoteFieldsSalt };
  saveQuote(deps.db, { quoteHash: digestOf(deps.domain, 'QuoteEnvelope', message), orderId: message.orderId, quote, opening });
  return json(200, { quote: signedToWire('QuoteEnvelope', quote), opening });
}

export function handleDeliver(deps: ProviderServiceDeps, raw: unknown): HttpResult {
  let parsed;
  try {
    const b = bodyOf(raw);
    if (typeof b.deliveryId !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(b.deliveryId)) throw new WireError('deliveryId');
    if (!Array.isArray(b.leaves) || b.leaves.length !== invoiceFields.length || !b.leaves.every((l) => typeof l === 'string' && /^0x[0-9a-fA-F]{64}$/.test(l))) {
      throw new WireError('leaves');
    }
    parsed = {
      mandate: parseSigned('Mandate', b.mandate),
      acceptance: parseSigned('OrderAcceptance', b.acceptance),
      releaseRequest: parseSigned('ReleaseRequest', b.releaseRequest),
      deliveryId: b.deliveryId.toLowerCase() as Hex,
      leaves: (b.leaves as string[]).map((l) => l.toLowerCase() as Hex),
      fields: parseFields(b.fields),
    };
  } catch {
    return json(400, { code: 'MALFORMED_REQUEST' });
  }
  const { domain } = deps;
  const mandate = parsed.mandate.message;
  if (!sameAddress(mandate.buyerAgent, deps.pinned.buyerAgent)) return json(403, { code: 'BINDING_MISMATCH' });
  const acceptance = parsed.acceptance.message;
  const request = parsed.releaseRequest.message;

  try {
    const { delivery } = findOrCreateDelivery(deps.db, parsed.deliveryId, () => {
      if (!signedBy(domain, 'Mandate', parsed.mandate, deps.pinned.bankAuthority)) throw new Refused(401, 'BAD_SIGNATURE');
      if (
        !signedBy(domain, 'OrderAcceptance', parsed.acceptance, mandate.buyerAgent) ||
        !signedBy(domain, 'ReleaseRequest', parsed.releaseRequest, mandate.buyerAgent)
      ) {
        throw new Refused(401, 'BAD_SIGNATURE');
      }
      const mandateHash = digestOf(domain, 'Mandate', mandate);
      const releaseRequestHash = digestOf(domain, 'ReleaseRequest', request);
      if (
        acceptance.orderId !== mandate.orderId ||
        request.orderId !== mandate.orderId ||
        acceptance.mandateHash !== mandateHash ||
        request.acceptanceHash !== digestOf(domain, 'OrderAcceptance', acceptance) ||
        parsed.deliveryId !== deliveryIdOf(mandate.orderId, releaseRequestHash)
      ) {
        throw new Refused(403, 'BINDING_MISMATCH');
      }

      // The acceptance must select a quote this provider signed for this order.
      const own = readQuote(deps.db, acceptance.selectedQuoteHash);
      if (own === undefined || own.orderId !== mandate.orderId) throw new Refused(403, 'NOT_OUR_QUOTE');
      const quote = own.quote.message;
      const opening = own.opening;

      // The checks the repository verifier makes on the quote, acceptance and request
      // (packages/verifier/src/local.ts), made before any field is read: the quote names the
      // presented mandate; the acceptance agrees the quote's fee, within the cap, and pays this
      // provider's pinned address; the signed times are in order and within the quote's life.
      if (quote.mandateHash !== mandateHash) throw new Refused(403, 'BINDING_MISMATCH');
      if (acceptance.agreedFee !== quote.fee || quote.fee > mandate.maxFee) throw new Refused(403, 'FEE_MISMATCH');
      if (!sameAddress(acceptance.payoutRecipient, deps.identity.payout) || !sameAddress(quote.payoutRecipient, deps.identity.payout)) {
        throw new Refused(403, 'RECIPIENT_MISMATCH');
      }
      if (!(mandate.issuedAt <= quote.quotedAt && quote.quotedAt <= acceptance.acceptedAt && acceptance.acceptedAt <= request.requestedAt)) {
        throw new Refused(403, 'TIMESTAMP_ORDER');
      }
      if (acceptance.acceptedAt > quote.quoteExpiry) throw new Refused(403, 'QUOTE_EXPIRED');

      // Each released value must reproduce its leaf, and the nine leaves the signed root.
      for (const f of parsed.fields) {
        let leaf: Hex;
        try {
          leaf = leafFor(mandate.orderId, f.index, f.fieldValueSalt, f.value);
        } catch {
          throw new Refused(403, 'LEAF_MISMATCH');
        }
        if (invoiceFields[f.index] !== f.name || parsed.leaves[f.index] !== leaf) throw new Refused(403, 'LEAF_MISMATCH');
      }
      if (commitmentFromLeaves(mandate.orderId, parsed.leaves) !== mandate.recordCommitment) {
        throw new Refused(403, 'ROOT_MISMATCH');
      }

      // The released names must open this provider's own quote and the signed request.
      const names = parsed.fields.map((f) => f.name);
      const released = commitFieldSet(opening.quoteFieldsSalt, names);
      if (released !== quote.requiredFieldsCommit || released !== request.requestedFieldsCommit || names.length !== quote.requiredFieldCount) {
        throw new Refused(403, 'FIELD_SET_MISMATCH');
      }

      const ack: DeliveryAck = {
        orderId: mandate.orderId,
        deliveryId: parsed.deliveryId,
        releaseRequestHash,
        releasedFieldsCommit: released,
        recordCommitment: mandate.recordCommitment,
        ackedAt: clockOrRefuse(deps.clock),
      };
      const signed = signRecord(domain, 'DeliveryAck', ack, deps.signerKey);
      return { orderId: mandate.orderId, ack: signed, fields: { quoteHash: own.quoteHash, fields: parsed.fields } };
    });
    return json(200, signedToWire('DeliveryAck', delivery.ack));
  } catch (err) {
    if (err instanceof Refused) return json(err.status, { code: err.code });
    throw err;
  }
}

export function handleVerify(deps: ProviderServiceDeps, raw: unknown): HttpResult {
  let receipt;
  try {
    receipt = parseSigned('ReleaseReceipt', bodyOf(raw).receipt);
  } catch {
    return json(400, { code: 'MALFORMED_REQUEST' });
  }
  const { domain } = deps;
  if (!signedBy(domain, 'ReleaseReceipt', receipt, deps.pinned.releaseAuthority)) return json(401, { code: 'BAD_SIGNATURE' });
  const r = receipt.message;
  const delivery = readDelivery(deps.db, r.deliveryId);
  if (delivery === undefined) return json(404, { code: 'NO_DELIVERY' });
  const ack = delivery.ack.message;
  if (
    r.deliveryAckHash !== digestOf(domain, 'DeliveryAck', ack) ||
    r.orderId !== delivery.orderId ||
    r.releaseRequestHash !== ack.releaseRequestHash ||
    r.releasedFieldsCommit !== ack.releasedFieldsCommit
  ) {
    return json(403, { code: 'BINDING_MISMATCH' });
  }
  if (!(r.authorizedAt <= ack.ackedAt && ack.ackedAt <= r.releasedAt)) return json(403, { code: 'TIMESTAMP_ORDER' });

  try {
    const { result } = findOrCreateResult(deps.db, r.deliveryId, (stored) => {
      const { quoteHash } = stored.fields;
      const { fields } = stored.fields;
      // The quote policy requires every CHECK_INPUTS field, so a delivery under it holds both.
      const vendor = fields.find((f) => f.name === 'vendor_id')?.value;
      const account = fields.find((f) => f.name === 'payee_account_ref')?.value;
      if (typeof vendor !== 'string' || typeof account !== 'string') throw new Refused(422, 'CHECK_FIELDS_MISSING');
      const own = readQuote(deps.db, quoteHash);
      if (own === undefined) throw new Refused(500, 'QUOTE_MISSING');
      const quote = own.quote.message;

      // Every refusal comes before the check runs: a refused attempt runs no check.
      const now = clockOrRefuse(deps.clock);
      const verdictCode = pairMatches(vendor, account) ? MATCH : MISMATCH;
      const resultOutcomeSalt = random32();
      const message: VerificationResult = {
        orderId: r.orderId,
        releaseReceiptHash: digestOf(domain, 'ReleaseReceipt', r),
        outcomeCommit: outcomeCommit(r.orderId, resultOutcomeSalt, verdictCode),
        checkCompleted: true,
        invoicedFee: quote.fee,
        payoutRecipient: deps.identity.payout,
        completedAt: now > r.releasedAt ? now : r.releasedAt,
      };
      return { result: signRecord(domain, 'VerificationResult', message, deps.signerKey), opening: { verdictCode, resultOutcomeSalt } };
    });
    return json(200, {
      result: signedToWire('VerificationResult', result.result),
      opening: { verdictCode: result.opening.verdictCode, resultOutcomeSalt: result.opening.resultOutcomeSalt },
    });
  } catch (err) {
    if (err instanceof Refused) return json(err.status, { code: err.code });
    throw err;
  }
}
