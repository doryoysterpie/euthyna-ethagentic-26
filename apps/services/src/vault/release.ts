import type { DatabaseSync } from 'node:sqlite';
import { invoiceFields, type DeliveryAck, type RecordDomain, type ReleaseReceipt } from '@euthyna/shared';
import type { Hex } from 'viem';
import { parseStrictJson } from '../chain/strict-json.ts';
import { ClockOutOfRange, type Clock } from '../clock.ts';
import type { Pinned } from '../config.ts';
import { StoredRecordError } from '../store.ts';
import { allLeaves } from '../records/leaves.ts';
import { digestOf, parseSigned, signedBy, signedToWire, signRecord, type Signed } from '../records/wire.ts';
import { DeadlinePassed, type OutboundClient } from './outbound.ts';
import { checkRelease, type CheckedRelease } from './release-checks.ts';
import { readReservation, recordDelivery, reserve, type ReservationOutcome, type ReservationRow } from './reservations.ts';

// POST /release: request checks, then the reservation state, then (only after the reservation
// commits) the stored-acknowledgement lookup or the delivery, then the receipt, written once.
// No clock is read after a request leaves: the receipt's releasedAt is the later of the time the
// outbound client read just before the transport call and the acknowledgement's ackedAt.

export interface ReleaseDeps {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly domain: RecordDomain;
  readonly pinned: Pinned;
  readonly outbound: OutboundClient;
  readonly releaseKey: Hex;
  readonly onReservationDecision?: (kind: ReservationOutcome['kind']) => void;
}

export interface HttpResult {
  readonly status: number;
  /** JSON text. */
  readonly body: string;
}

const json = (status: number, value: unknown): HttpResult => ({ status, body: JSON.stringify(value) });
/**
 * The receipt and acknowledgement of a DELIVERED row, written from the records as the record parser
 * read them from the store (reservations.ts), never from stored text.
 */
const stored = (row: ReservationRow): HttpResult => {
  if (row.receipt === null || row.ack === null) throw new StoredRecordError();
  return json(200, { receipt: signedToWire('ReleaseReceipt', row.receipt), ack: signedToWire('DeliveryAck', row.ack) });
};

/** Per store, the order whose delivery or acknowledgement lookup is in flight, and its result. */
const inFlight = new WeakMap<DatabaseSync, Map<Hex, Promise<HttpResult>>>();

/**
 * Runs `attempt` for `orderId` unless one is already in flight for it. An overlapping identical
 * call waits for that attempt instead of sending again, then returns the stored receipt; if the
 * attempt stored none, it makes its own attempt.
 */
async function once(db: DatabaseSync, orderId: Hex, attempt: () => Promise<HttpResult>): Promise<HttpResult> {
  let flights = inFlight.get(db);
  if (flights === undefined) inFlight.set(db, (flights = new Map()));
  const running = flights.get(orderId);
  if (running !== undefined) {
    await running.catch(() => undefined);
    const row = readReservation(db, orderId);
    if (row?.state === 'DELIVERED') return stored(row);
    return once(db, orderId, attempt);
  }
  const p = attempt();
  flights.set(orderId, p);
  try {
    return await p;
  } finally {
    flights.delete(orderId);
  }
}

/** The `code` of a JSON refusal body, or undefined when the body is not one. */
function codeOf(text: string): unknown {
  try {
    const v = parseStrictJson(text);
    return typeof v === 'object' && v !== null ? (v as { code?: unknown }).code : undefined;
  } catch {
    return undefined;
  }
}

export async function handleRelease(deps: ReleaseDeps, raw: unknown): Promise<HttpResult> {
  const checked = checkRelease(deps, raw);
  if (!checked.ok) return json(checked.status, { code: checked.code });

  const mandate = checked.body.mandate.message;
  const outcome = reserve(deps.db, deps.clock, {
    orderId: mandate.orderId,
    acceptanceHash: checked.acceptanceHash,
    releaseRequestHash: checked.releaseRequestHash,
    providerSigner: checked.winning.message.providerSigner,
    deliveryId: checked.deliveryId,
    names: checked.names,
    agreedFee: checked.body.acceptance.message.agreedFee,
    requestedAt: checked.body.releaseRequest.message.requestedAt,
    quoteExpiry: checked.winning.message.quoteExpiry,
    mandateExpiry: mandate.expiry,
  });

  deps.onReservationDecision?.(outcome.kind);
  switch (outcome.kind) {
    case 'refused':
      return json(outcome.status, { code: outcome.code });
    case 'delivered':
      return stored(outcome.row);
    case 'retry':
      // An identical retry: ask for a stored acknowledgement first. That lookup carries no value.
      // Only the provider's explicit 404 NO_DELIVERY leads to a resend. A transport failure or any
      // other answer keeps the row RESERVED, sends nothing and asks the caller to retry. A retry
      // that overlaps an attempt in flight for the order waits for it instead.
      return once(deps.db, outcome.row.orderId, async () => {
        const lookup = await deps.outbound
          .send(outcome.row.providerSigner, 'GET', `/deliveries/${outcome.row.deliveryId}/ack`)
          .catch((err: unknown) => (err instanceof ClockOutOfRange ? err : undefined));
        if (lookup instanceof ClockOutOfRange) return json(503, { code: 'CLOCK_OUT_OF_RANGE' });
        if (lookup?.status === 200) return finish(deps, checked, outcome.row, lookup.body, lookup.sentAt);
        if (lookup?.status === 404 && codeOf(lookup.body) === 'NO_DELIVERY') return deliver(deps, checked, outcome.row);
        return json(503, { code: 'ACK_LOOKUP_FAILED' });
      });
    case 'reserved':
      return once(deps.db, outcome.row.orderId, () => deliver(deps, checked, outcome.row));
  }
}

async function deliver(deps: ReleaseDeps, checked: CheckedRelease, row: ReservationRow): Promise<HttpResult> {
  const mandate = checked.body.mandate.message;
  const { order } = checked;
  // The released tuples come from the row's stored names and from nothing else.
  const fields = row.names.map((name) => {
    const index = (invoiceFields as readonly string[]).indexOf(name);
    const field = invoiceFields[index]!;
    return { index, name, value: order.invoice[field], fieldValueSalt: order.salts[field] };
  });
  const payload = {
    mandate: signedToWire('Mandate', checked.body.mandate),
    acceptance: signedToWire('OrderAcceptance', checked.body.acceptance),
    releaseRequest: signedToWire('ReleaseRequest', checked.body.releaseRequest),
    deliveryId: row.deliveryId,
    leaves: allLeaves(order.orderId, order.invoice, order.salts),
    fields,
  };
  let res;
  try {
    // The mandate deadline is enforced by the outbound client after the payload is built, at the
    // moment of dispatch, on the first attempt and on every resend. A refusal leaves the row RESERVED.
    res = await deps.outbound.send(row.providerSigner, 'POST', '/deliver', payload, { notAfter: mandate.expiry });
  } catch (err) {
    if (err instanceof DeadlinePassed) return json(403, { code: 'MANDATE_EXPIRED' });
    if (err instanceof ClockOutOfRange) return json(503, { code: 'CLOCK_OUT_OF_RANGE' });
    return json(502, { code: 'PROVIDER_UNREACHABLE' });
  }
  if (res.status !== 200) return json(502, { code: 'PROVIDER_REFUSED', providerStatus: res.status });
  return finish(deps, checked, row, res.body, res.sentAt);
}

function finish(deps: ReleaseDeps, checked: CheckedRelease, row: ReservationRow, ackText: string, sentAt: bigint): HttpResult {
  let ack: Signed<'DeliveryAck'>;
  try {
    ack = parseSigned('DeliveryAck', parseStrictJson(ackText));
  } catch {
    return json(502, { code: 'BAD_ACK' });
  }
  const a: DeliveryAck = ack.message;
  const request = checked.body.releaseRequest.message;
  if (
    !signedBy(deps.domain, 'DeliveryAck', ack, row.providerSigner) ||
    a.orderId !== row.orderId ||
    a.deliveryId !== row.deliveryId ||
    a.releaseRequestHash !== row.releaseRequestHash ||
    a.releasedFieldsCommit !== request.requestedFieldsCommit ||
    a.recordCommitment !== checked.body.mandate.message.recordCommitment ||
    a.ackedAt < row.authorizedAt
  ) {
    return json(502, { code: 'BAD_ACK' });
  }

  const receipt: ReleaseReceipt = {
    orderId: row.orderId,
    acceptanceHash: row.acceptanceHash,
    releaseRequestHash: row.releaseRequestHash,
    deliveryId: row.deliveryId,
    deliveryAckHash: digestOf(deps.domain, 'DeliveryAck', a),
    releasedFieldsCommit: a.releasedFieldsCommit,
    authorizedAt: row.authorizedAt,
    releasedAt: sentAt > a.ackedAt ? sentAt : a.ackedAt,
  };
  const signed = signRecord(deps.domain, 'ReleaseReceipt', receipt, deps.releaseKey);
  return stored(recordDelivery(deps.db, row.orderId, ack, signed));
}
