import type { DatabaseSync } from 'node:sqlite';
import type { FieldName } from '@euthyna/shared';
import type { Hex } from 'viem';
import { isFieldName } from '../records/leaves.ts';
import type { Signed } from '../records/wire.ts';
import { readStatement, StoredRecordError, storedJson, storedSigned, writeTransaction } from '../store.ts';

// A provider's private store. Each find-or-create runs inside one BEGIN IMMEDIATE transaction:
// a stored record is returned as is; on a miss the work runs once, its record is inserted, and
// every later caller of the same deliveryId receives that stored record. Every signed record and
// opening is parsed, with the record parser's bounds, before it is written and again when it is
// read; a row outside them throws StoredRecordError and is neither written nor served.

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The delivered fields as stored: the quote they open and the released values. */
export interface StoredFields {
  readonly quoteHash: Hex;
  readonly fields: readonly unknown[];
}

function parseStoredFields(text: string): StoredFields {
  const v = storedJson(text);
  if (!isObject(v) || typeof v.quoteHash !== 'string' || !BYTES32.test(v.quoteHash) || !Array.isArray(v.fields)) throw new StoredRecordError();
  return { quoteHash: v.quoteHash as Hex, fields: v.fields };
}

/** A quote's field-set opening as stored. */
export interface QuoteOpening {
  readonly requiredFields: readonly FieldName[];
  readonly quoteFieldsSalt: Hex;
}

function parseQuoteOpening(text: string): QuoteOpening {
  const v = storedJson(text);
  if (
    !isObject(v) ||
    !Array.isArray(v.requiredFields) ||
    !v.requiredFields.every((n) => typeof n === 'string' && isFieldName(n)) ||
    typeof v.quoteFieldsSalt !== 'string' ||
    !BYTES32.test(v.quoteFieldsSalt)
  ) {
    throw new StoredRecordError();
  }
  return { requiredFields: v.requiredFields as FieldName[], quoteFieldsSalt: v.quoteFieldsSalt as Hex };
}

/** A result's opening as stored. */
export interface ResultOpening {
  readonly verdictCode: 1 | 2;
  readonly resultOutcomeSalt: Hex;
}

function parseResultOpening(text: string): ResultOpening {
  const v = storedJson(text);
  if (!isObject(v) || (v.verdictCode !== 1 && v.verdictCode !== 2) || typeof v.resultOutcomeSalt !== 'string' || !BYTES32.test(v.resultOutcomeSalt)) {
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

export interface NewDelivery {
  readonly orderId: string;
  readonly fieldsJson: string;
  readonly ackJson: string;
}

export interface StoredDelivery extends NewDelivery {
  readonly deliveryId: string;
  readonly ack: Signed<'DeliveryAck'>;
  readonly fields: StoredFields;
}

function checkedDelivery(deliveryId: string, d: NewDelivery): StoredDelivery {
  return { deliveryId, ...d, ack: storedSigned('DeliveryAck', d.ackJson), fields: parseStoredFields(d.fieldsJson) };
}

/** The stored delivery, parsed; throws StoredRecordError for a row outside the record parser's bounds. */
export function readDelivery(db: DatabaseSync, deliveryId: string): StoredDelivery | undefined {
  const row = db
    .prepare('SELECT delivery_id, order_id, fields_json, ack_json FROM deliveries WHERE delivery_id = ?')
    .get(deliveryId) as { delivery_id: string; order_id: string; fields_json: string; ack_json: string } | undefined;
  return row === undefined ? undefined : checkedDelivery(row.delivery_id, { orderId: row.order_id, fieldsJson: row.fields_json, ackJson: row.ack_json });
}

/**
 * Returns the stored delivery for `deliveryId`, or runs `create` (verify, sign) and stores its
 * output. `create` must be synchronous and local. If it throws, nothing is stored.
 */
export function findOrCreateDelivery(
  db: DatabaseSync,
  deliveryId: string,
  create: () => NewDelivery,
): { readonly created: boolean; readonly delivery: StoredDelivery } {
  return writeTransaction(db, () => {
    const stored = readDelivery(db, deliveryId);
    if (stored !== undefined) return { created: false, delivery: stored };
    const fresh = checkedDelivery(deliveryId, create());
    db.prepare('INSERT INTO deliveries (delivery_id, order_id, fields_json, ack_json) VALUES (?, ?, ?, ?)').run(
      deliveryId,
      fresh.orderId,
      fresh.fieldsJson,
      fresh.ackJson,
    );
    return { created: true, delivery: fresh };
  });
}

export interface StoredResult {
  readonly resultJson: string;
  readonly openingJson: string;
}

function checkResult(r: StoredResult): StoredResult {
  storedSigned('VerificationResult', r.resultJson);
  parseResultOpening(r.openingJson);
  return r;
}

/** The stored result; throws StoredRecordError for a row outside the record parser's bounds. */
export function readResult(db: DatabaseSync, deliveryId: string): StoredResult | undefined {
  const row = db.prepare('SELECT result_json, opening_json FROM results WHERE delivery_id = ?').get(deliveryId) as
    | { result_json: string; opening_json: string }
    | undefined;
  return row === undefined ? undefined : checkResult({ resultJson: row.result_json, openingJson: row.opening_json });
}

export function checkCount(db: DatabaseSync): bigint {
  const row = readStatement(db, "SELECT value FROM counters WHERE name = 'checks'").get() as { value: bigint } | undefined;
  return row === undefined ? 0n : row.value;
}

/**
 * Returns the stored result for `deliveryId`, or runs the check once through `run`, increments
 * the check counter and stores the result with its opening, all in one transaction.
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
    if (delivery === undefined) throw new Error(`no delivery stored under ${deliveryId}`);
    const fresh = checkResult(run(delivery));
    db.prepare(
      "INSERT INTO counters (name, value) VALUES ('checks', 1) ON CONFLICT (name) DO UPDATE SET value = value + 1",
    ).run();
    db.prepare('INSERT INTO results (delivery_id, result_json, opening_json) VALUES (?, ?, ?)').run(
      deliveryId,
      fresh.resultJson,
      fresh.openingJson,
    );
    return { created: true, result: fresh };
  });
}

export function readQuotePolicy<T>(db: DatabaseSync): T | undefined {
  const row = db.prepare('SELECT policy_json FROM quote_policy WHERE id = 1').get() as { policy_json: string } | undefined;
  return row === undefined ? undefined : (storedJson(row.policy_json) as T);
}

/** Replaces the quote policy; the next /quote reads it, with no restart. */
export function writeQuotePolicy(db: DatabaseSync, policy: unknown): void {
  writeTransaction(db, () => {
    db.prepare(
      'INSERT INTO quote_policy (id, policy_json) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET policy_json = excluded.policy_json',
    ).run(JSON.stringify(policy));
  });
}

export interface StoredQuote {
  readonly quoteHash: string;
  readonly orderId: string;
  readonly quoteJson: string;
  readonly openingJson: string;
}

/** A stored quote, parsed. */
export interface ReadQuote extends StoredQuote {
  readonly quote: Signed<'QuoteEnvelope'>;
  readonly opening: QuoteOpening;
}

function checkedQuote(q: StoredQuote): ReadQuote {
  return { ...q, quote: storedSigned('QuoteEnvelope', q.quoteJson), opening: parseQuoteOpening(q.openingJson) };
}

/** Keeps each quote this provider signed, with its field-set opening, by quote digest; a quote outside the record parser's bounds throws StoredRecordError and is not kept. */
export function saveQuote(db: DatabaseSync, q: StoredQuote): void {
  checkedQuote(q);
  writeTransaction(db, () => {
    db.prepare('INSERT OR IGNORE INTO quotes (quote_hash, order_id, quote_json, opening_json) VALUES (?, ?, ?, ?)').run(
      q.quoteHash,
      q.orderId,
      q.quoteJson,
      q.openingJson,
    );
  });
}

/** The stored quote, parsed; throws StoredRecordError for a row outside the record parser's bounds. */
export function readQuote(db: DatabaseSync, quoteHash: string): ReadQuote | undefined {
  const row = db.prepare('SELECT quote_hash, order_id, quote_json, opening_json FROM quotes WHERE quote_hash = ?').get(quoteHash) as
    | { quote_hash: string; order_id: string; quote_json: string; opening_json: string }
    | undefined;
  return row === undefined
    ? undefined
    : checkedQuote({ quoteHash: row.quote_hash, orderId: row.order_id, quoteJson: row.quote_json, openingJson: row.opening_json });
}
