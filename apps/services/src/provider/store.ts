import type { DatabaseSync } from 'node:sqlite';
import type { FieldName } from '@euthyna/shared';
import type { Hex } from 'viem';
import { isFieldName } from '../records/leaves.ts';
import { signedToWire, type Signed } from '../records/wire.ts';
import { readStatement, StoredRecordError, storedJson, storedSigned, writeTransaction } from '../store.ts';
import { parseFields, parseQuotePolicy, quotePolicyText, type DeliveredField, type QuotePolicyText } from './parsers.ts';

// A provider's private store. Each find-or-create runs inside one BEGIN IMMEDIATE transaction:
// a stored record is returned as is; on a miss the work runs once, its record is inserted, and
// every later caller of the same deliveryId receives that stored record.
//
// One function writes each kind of row and one reads it, and both run its parser: the record parser
// for signed records (storedSigned), and parseFields, parseQuotePolicy and the opening parsers here
// for the rest. A write stores the text written again from the parsed value, never the text it was
// given, and a read returns parsed values only, so a route can serve nothing but a re-serialised
// parsed record. A row outside its parser throws StoredRecordError and is neither written nor served.

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

/** True when `v` is a plain object whose own keys are exactly `keys`. */
function exactly(v: unknown, keys: readonly string[]): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const own = Object.keys(v).sort();
  return own.length === keys.length && [...keys].sort().every((k, i) => own[i] === k);
}

/** The delivered fields as stored: the quote they open and the released values. */
export interface StoredFields {
  readonly quoteHash: Hex;
  readonly fields: readonly DeliveredField[];
}

function parseStoredFields(v: unknown): StoredFields {
  if (!exactly(v, ['quoteHash', 'fields']) || typeof v.quoteHash !== 'string' || !BYTES32.test(v.quoteHash)) throw new StoredRecordError();
  try {
    return { quoteHash: v.quoteHash as Hex, fields: parseFields(v.fields) };
  } catch {
    throw new StoredRecordError();
  }
}

/** A quote's field-set opening as stored. */
export interface QuoteOpening {
  readonly requiredFields: readonly FieldName[];
  readonly quoteFieldsSalt: Hex;
}

function parseQuoteOpening(v: unknown): QuoteOpening {
  if (
    !exactly(v, ['requiredFields', 'quoteFieldsSalt']) ||
    !Array.isArray(v.requiredFields) ||
    !v.requiredFields.every((n) => typeof n === 'string' && isFieldName(n)) ||
    typeof v.quoteFieldsSalt !== 'string' ||
    !BYTES32.test(v.quoteFieldsSalt)
  ) {
    throw new StoredRecordError();
  }
  return { requiredFields: [...(v.requiredFields as FieldName[])], quoteFieldsSalt: v.quoteFieldsSalt as Hex };
}

/** A result's opening as stored. */
export interface ResultOpening {
  readonly verdictCode: 1 | 2;
  readonly resultOutcomeSalt: Hex;
}

function parseResultOpening(v: unknown): ResultOpening {
  if (!exactly(v, ['verdictCode', 'resultOutcomeSalt']) || (v.verdictCode !== 1 && v.verdictCode !== 2) || typeof v.resultOutcomeSalt !== 'string' || !BYTES32.test(v.resultOutcomeSalt)) {
    throw new StoredRecordError();
  }
  return { verdictCode: v.verdictCode, resultOutcomeSalt: v.resultOutcomeSalt as Hex };
}

export function migrateProviderStore(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS deliveries (
      delivery_id  TEXT PRIMARY KEY,
      order_id     TEXT NOT NULL,
      fields_json  TEXT NOT NULL,
      ack_json     TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS results (
      delivery_id   TEXT PRIMARY KEY REFERENCES deliveries (delivery_id),
      result_json   TEXT NOT NULL,
      opening_json  TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS counters (
      name   TEXT PRIMARY KEY,
      value  INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS quotes (
      quote_hash    TEXT PRIMARY KEY,
      order_id      TEXT NOT NULL,
      quote_json    TEXT NOT NULL,
      opening_json  TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS quote_policy (
      id           INTEGER PRIMARY KEY CHECK (id = 1),
      policy_json  TEXT NOT NULL
    ) STRICT;
  `);
}

export interface Delivery {
  readonly orderId: Hex;
  readonly ack: Signed<'DeliveryAck'>;
  readonly fields: StoredFields;
}

export interface StoredDelivery extends Delivery {
  readonly deliveryId: string;
}

const ORDER_ID = BYTES32;

/** The two columns a delivery is stored as, written from the parsed values. */
function deliveryText(d: Delivery): { orderId: string; fieldsJson: string; ackJson: string } {
  return {
    orderId: d.orderId,
    fieldsJson: JSON.stringify({ quoteHash: d.fields.quoteHash, fields: d.fields.fields }),
    ackJson: JSON.stringify(signedToWire('DeliveryAck', d.ack)),
  };
}

/** Reads a delivery's columns through the parsers; the one reader of the deliveries table. */
function parsedDelivery(deliveryId: string, orderId: string, fieldsJson: string, ackJson: string): StoredDelivery {
  if (!ORDER_ID.test(orderId)) throw new StoredRecordError();
  return { deliveryId, orderId: orderId as Hex, ack: storedSigned('DeliveryAck', ackJson), fields: parseStoredFields(storedJson(fieldsJson)) };
}

/** The stored delivery, parsed; throws StoredRecordError for a row outside the parsers' bounds. */
export function readDelivery(db: DatabaseSync, deliveryId: string): StoredDelivery | undefined {
  const row = db
    .prepare('SELECT delivery_id, order_id, fields_json, ack_json FROM deliveries WHERE delivery_id = ?')
    .get(deliveryId) as { delivery_id: string; order_id: string; fields_json: string; ack_json: string } | undefined;
  return row === undefined ? undefined : parsedDelivery(row.delivery_id, row.order_id, row.fields_json, row.ack_json);
}

/**
 * Returns the stored delivery for `deliveryId`, or runs `create` (verify, sign) and stores its
 * output, written from the parsed values and read back through the parsers before it is inserted.
 * `create` must be synchronous and local. If it throws, nothing is stored.
 */
export function findOrCreateDelivery(
  db: DatabaseSync,
  deliveryId: string,
  create: () => Delivery,
): { readonly created: boolean; readonly delivery: StoredDelivery } {
  return writeTransaction(db, () => {
    const stored = readDelivery(db, deliveryId);
    if (stored !== undefined) return { created: false, delivery: stored };
    const text = deliveryText(create());
    const fresh = parsedDelivery(deliveryId, text.orderId, text.fieldsJson, text.ackJson);
    db.prepare('INSERT INTO deliveries (delivery_id, order_id, fields_json, ack_json) VALUES (?, ?, ?, ?)').run(
      deliveryId,
      text.orderId,
      text.fieldsJson,
      text.ackJson,
    );
    return { created: true, delivery: fresh };
  });
}

export interface StoredResult {
  readonly result: Signed<'VerificationResult'>;
  readonly opening: ResultOpening;
}

/** Reads a result's columns through the parsers; the one reader of the results table. */
function parsedResult(resultJson: string, openingJson: string): StoredResult {
  return { result: storedSigned('VerificationResult', resultJson), opening: parseResultOpening(storedJson(openingJson)) };
}

/** The stored result, parsed; throws StoredRecordError for a row outside the parsers' bounds. */
export function readResult(db: DatabaseSync, deliveryId: string): StoredResult | undefined {
  const row = db.prepare('SELECT result_json, opening_json FROM results WHERE delivery_id = ?').get(deliveryId) as
    | { result_json: string; opening_json: string }
    | undefined;
  return row === undefined ? undefined : parsedResult(row.result_json, row.opening_json);
}

export function checkCount(db: DatabaseSync): bigint {
  const row = readStatement(db, "SELECT value FROM counters WHERE name = 'checks'").get() as { value: bigint } | undefined;
  return row === undefined ? 0n : row.value;
}

/**
 * Returns the stored result for `deliveryId`, or runs the check once through `run`, increments
 * the check counter and stores the result with its opening, written from the parsed values and read
 * back through the parsers before it is inserted, all in one transaction.
 */
export function findOrCreateResult(
  db: DatabaseSync,
  deliveryId: string,
  run: (delivery: StoredDelivery) => StoredResult,
): { readonly created: boolean; readonly result: StoredResult } {
  return writeTransaction(db, () => {
    const stored = readResult(db, deliveryId);
    if (stored !== undefined) return { created: false, result: stored };
    const delivery = readDelivery(db, deliveryId);
    if (delivery === undefined) throw new Error('no delivery stored under the delivery id');
    const made = run(delivery);
    const resultJson = JSON.stringify(signedToWire('VerificationResult', made.result));
    const openingJson = JSON.stringify({ verdictCode: made.opening.verdictCode, resultOutcomeSalt: made.opening.resultOutcomeSalt });
    const fresh = parsedResult(resultJson, openingJson);
    db.prepare(
      "INSERT INTO counters (name, value) VALUES ('checks', 1) ON CONFLICT (name) DO UPDATE SET value = value + 1",
    ).run();
    db.prepare('INSERT INTO results (delivery_id, result_json, opening_json) VALUES (?, ?, ?)').run(deliveryId, resultJson, openingJson);
    return { created: true, result: fresh };
  });
}

/**
 * The stored quote policy read through parseQuotePolicy, in its stored form (quotePolicyText);
 * throws StoredRecordError for a row the parser refuses. The type parameter only names the form a
 * caller reads it as.
 */
export function readQuotePolicy<T = QuotePolicyText>(db: DatabaseSync): T | undefined {
  const row = db.prepare('SELECT policy_json FROM quote_policy WHERE id = 1').get() as { policy_json: string } | undefined;
  if (row === undefined) return undefined;
  try {
    return quotePolicyText(parseQuotePolicy(storedJson(row.policy_json))) as T;
  } catch {
    throw new StoredRecordError();
  }
}

/**
 * Replaces the quote policy with `policy` as parseQuotePolicy reads it, written in its stored form;
 * a policy the parser refuses throws its message and writes nothing. The next /quote reads it, with
 * no restart.
 */
export function writeQuotePolicy(db: DatabaseSync, policy: unknown): void {
  const text = JSON.stringify(quotePolicyText(parseQuotePolicy(policy)));
  writeTransaction(db, () => {
    db.prepare(
      'INSERT INTO quote_policy (id, policy_json) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET policy_json = excluded.policy_json',
    ).run(text);
  });
}

export interface Quote {
  readonly quoteHash: Hex;
  readonly orderId: Hex;
  readonly quote: Signed<'QuoteEnvelope'>;
  readonly opening: QuoteOpening;
}

/** Reads a quote's columns through the parsers; the one reader of the quotes table. */
function parsedQuote(quoteHash: string, orderId: string, quoteJson: string, openingJson: string): Quote {
  if (!BYTES32.test(quoteHash) || !ORDER_ID.test(orderId)) throw new StoredRecordError();
  return { quoteHash: quoteHash as Hex, orderId: orderId as Hex, quote: storedSigned('QuoteEnvelope', quoteJson), opening: parseQuoteOpening(storedJson(openingJson)) };
}

/**
 * Keeps each quote this provider signed, with its field-set opening, by quote digest, written from
 * the parsed values and read back through the parsers before it is kept; a quote outside them throws
 * StoredRecordError and is not kept.
 */
export function saveQuote(db: DatabaseSync, q: Quote): void {
  const quoteJson = JSON.stringify(signedToWire('QuoteEnvelope', q.quote));
  const openingJson = JSON.stringify({ requiredFields: q.opening.requiredFields, quoteFieldsSalt: q.opening.quoteFieldsSalt });
  parsedQuote(q.quoteHash, q.orderId, quoteJson, openingJson);
  writeTransaction(db, () => {
    db.prepare('INSERT OR IGNORE INTO quotes (quote_hash, order_id, quote_json, opening_json) VALUES (?, ?, ?, ?)').run(
      q.quoteHash,
      q.orderId,
      quoteJson,
      openingJson,
    );
  });
}

/** The stored quote, parsed; throws StoredRecordError for a row outside the parsers' bounds. */
export function readQuote(db: DatabaseSync, quoteHash: string): Quote | undefined {
  const row = db.prepare('SELECT quote_hash, order_id, quote_json, opening_json FROM quotes WHERE quote_hash = ?').get(quoteHash) as
    | { quote_hash: string; order_id: string; quote_json: string; opening_json: string }
    | undefined;
  return row === undefined ? undefined : parsedQuote(row.quote_hash, row.order_id, row.quote_json, row.opening_json);
}
