import type { DatabaseSync } from 'node:sqlite';
import { strictAddress } from '@euthyna/shared';
import { ClockOutOfRange, readClock, type Clock } from '../clock.ts';
import { signedToWire, type Signed } from '../records/wire.ts';
import { readStatement, StoredRecordError, storedJson, storedSigned, writeTransaction } from '../store.ts';

// One reservation per order. The row is read and written inside one short BEGIN IMMEDIATE
// transaction on a table whose primary key is order_id; no network call happens inside it.
//
// The delivered acknowledgement and receipt are written by recordDelivery and read by toRow, and
// both run the record parser (storedSigned): the row holds the parsed records, never their stored
// text, so a route can only serve them written again from what the parser read.

export type Hex = `0x${string}`;

export interface ReservationRequest {
  readonly orderId: Hex;
  readonly acceptanceHash: Hex;
  readonly releaseRequestHash: Hex;
  readonly providerSigner: Hex;
  readonly deliveryId: Hex;
  readonly names: readonly string[];
  /** The fee the acceptance agreed, which the provider's result must invoice. */
  readonly agreedFee: bigint;
  /** Signed times from the authenticated request, in Unix seconds. */
  readonly requestedAt: bigint;
  readonly quoteExpiry: bigint;
  readonly mandateExpiry: bigint;
}

export interface ReservationRow {
  readonly orderId: Hex;
  readonly acceptanceHash: Hex;
  readonly releaseRequestHash: Hex;
  readonly providerSigner: Hex;
  readonly deliveryId: Hex;
  readonly names: readonly string[];
  /** Null only on a reservation carried over from a store written before schema versions. */
  readonly agreedFee: bigint | null;
  readonly authorizedAt: bigint;
  readonly state: 'RESERVED' | 'DELIVERED';
  /** Both set on a DELIVERED row and both null on a RESERVED one, as the record parser read them. */
  readonly ack: Signed<'DeliveryAck'> | null;
  readonly receipt: Signed<'ReleaseReceipt'> | null;
}

export type ReservationOutcome =
  | { readonly kind: 'reserved'; readonly row: ReservationRow }
  | { readonly kind: 'retry'; readonly row: ReservationRow }
  | { readonly kind: 'delivered'; readonly row: ReservationRow }
  | { readonly kind: 'refused'; readonly status: 403 | 409 | 503; readonly code: RefusalCode };

export type RefusalCode = 'QUOTE_EXPIRED' | 'MANDATE_EXPIRED' | 'TIMESTAMP_ORDER' | 'ORDER_RESERVED' | 'CLOCK_OUT_OF_RANGE';

interface RawRow {
  order_id: string;
  acceptance_hash: string;
  release_request_hash: string;
  provider_signer: string;
  delivery_id: string;
  names_json: string;
  agreed_fee: string | null;
  authorized_at: bigint;
  state: string;
  ack_json: string | null;
  receipt_json: string | null;
}

function storedNames(text: string): string[] {
  const names = storedJson(text);
  if (!Array.isArray(names) || !names.every((n) => typeof n === 'string')) throw new StoredRecordError();
  return names as string[];
}

/** A stored address, read by the one strict reader: one it refuses makes the row malformed. */
function storedAddress(value: unknown): Hex {
  try {
    return strictAddress(value, 'stored address');
  } catch {
    throw new StoredRecordError();
  }
}

/** Reads a row through the parsers; the one reader of the reservations table. */
function toRow(raw: RawRow): ReservationRow {
  const delivered = raw.state === 'DELIVERED';
  if (delivered !== (raw.ack_json !== null) || delivered !== (raw.receipt_json !== null)) throw new StoredRecordError();
  return {
    orderId: raw.order_id as Hex,
    acceptanceHash: raw.acceptance_hash as Hex,
    releaseRequestHash: raw.release_request_hash as Hex,
    providerSigner: storedAddress(raw.provider_signer),
    deliveryId: raw.delivery_id as Hex,
    names: storedNames(raw.names_json),
    agreedFee: raw.agreed_fee === null ? null : BigInt(raw.agreed_fee),
    authorizedAt: raw.authorized_at,
    state: delivered ? 'DELIVERED' : 'RESERVED',
    ack: raw.ack_json === null ? null : storedSigned('DeliveryAck', raw.ack_json),
    receipt: raw.receipt_json === null ? null : storedSigned('ReleaseReceipt', raw.receipt_json),
  };
}

export function readReservation(db: DatabaseSync, orderId: Hex): ReservationRow | undefined {
  const raw = readStatement(db, 'SELECT * FROM reservations WHERE order_id = ?').get(orderId) as RawRow | undefined;
  return raw === undefined ? undefined : toRow(raw);
}

export function countReservations(db: DatabaseSync): number {
  const row = readStatement(db, 'SELECT COUNT(*) AS n FROM reservations').get() as { n: bigint };
  return Number(row.n);
}

/**
 * Applies the reservation state rules for an authenticated release request.
 * No row: a first authorization, checked against the clock, then inserted as RESERVED.
 * Same release request: DELIVERED returns the stored row; RESERVED is an identical retry.
 * A different release request for a reserved order: 409 ORDER_RESERVED.
 */
export function reserve(db: DatabaseSync, clock: Clock, req: ReservationRequest): ReservationOutcome {
  // Read before the transaction: a signer the strict reader refuses writes nothing.
  const providerSigner = strictAddress(req.providerSigner, 'the reservation\'s provider signer is not an address');
  return writeTransaction(db, (): ReservationOutcome => {
    const existing = readReservation(db, req.orderId);
    if (existing !== undefined) {
      if (existing.releaseRequestHash !== req.releaseRequestHash) {
        return { kind: 'refused', status: 409, code: 'ORDER_RESERVED' };
      }
      return existing.state === 'DELIVERED' ? { kind: 'delivered', row: existing } : { kind: 'retry', row: existing };
    }

    let now: bigint;
    try {
      now = readClock(clock);
    } catch (err) {
      if (err instanceof ClockOutOfRange) return { kind: 'refused', status: 503, code: 'CLOCK_OUT_OF_RANGE' };
      throw err;
    }
    if (now > req.quoteExpiry) return { kind: 'refused', status: 403, code: 'QUOTE_EXPIRED' };
    if (now > req.mandateExpiry) return { kind: 'refused', status: 403, code: 'MANDATE_EXPIRED' };
    if (req.requestedAt > now) return { kind: 'refused', status: 403, code: 'TIMESTAMP_ORDER' };

    db.prepare(
      `INSERT INTO reservations
         (order_id, acceptance_hash, release_request_hash, provider_signer, delivery_id,
          names_json, agreed_fee, authorized_at, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED')`,
    ).run(
      req.orderId,
      req.acceptanceHash,
      req.releaseRequestHash,
      providerSigner,
      req.deliveryId,
      JSON.stringify(req.names),
      req.agreedFee.toString(),
      now,
    );
    const row = readReservation(db, req.orderId);
    if (row === undefined) throw new Error('reservation row missing after insert');
    return { kind: 'reserved', row };
  });
}

/**
 * Stores a signed receipt and its acknowledgement only if the row has none, marks the row
 * DELIVERED, and returns the row as stored. A second caller gets the first caller's receipt. The
 * one writer of the two records: each is written from the parsed record and read back through the
 * record parser before the write, so a record the parser refuses throws StoredRecordError and
 * leaves the row as it was.
 */
export function recordDelivery(db: DatabaseSync, orderId: Hex, ack: Signed<'DeliveryAck'>, receipt: Signed<'ReleaseReceipt'>): ReservationRow {
  let ackJson: string;
  let receiptJson: string;
  try {
    ackJson = JSON.stringify(signedToWire('DeliveryAck', ack));
    receiptJson = JSON.stringify(signedToWire('ReleaseReceipt', receipt));
  } catch {
    throw new StoredRecordError();
  }
  storedSigned('DeliveryAck', ackJson);
  storedSigned('ReleaseReceipt', receiptJson);
  return writeTransaction(db, () => {
    db.prepare(
      `UPDATE reservations SET state = 'DELIVERED', ack_json = ?, receipt_json = ?
        WHERE order_id = ? AND receipt_json IS NULL`,
    ).run(ackJson, receiptJson, orderId);
    const row = readReservation(db, orderId);
    if (row === undefined) throw new Error('no reservation for delivery');
    return row;
  });
}
