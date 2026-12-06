import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  commitFieldSet,
  invoiceFields,
  recordCommitment,
  type FieldName,
  type Invoice,
  type Mandate,
  type RecordDomain,
} from '@euthyna/shared';
import { bytesToHex, type Address, type Hex } from 'viem';
import { readClock, withinSeconds, type Clock } from '../clock.ts';
import { isFieldName } from '../records/leaves.ts';
import { digestOf, fitsUint, IntegerRangeError, signedToWire, signRecord, type Signed } from '../records/wire.ts';
import { StoredRecordError, storedJson, storedSigned, writeTransaction } from '../store.ts';

// Order creation (run by bankctl inside vault-release only) and the stored order it leaves.

export interface BankPolicy {
  readonly allowedFields: readonly FieldName[];
  /** Maximum fee in token base units. */
  readonly maxFee: bigint;
  readonly mandateTtlSeconds: bigint;
}

export interface StoredOrder {
  readonly orderId: Hex;
  readonly mandate: Signed<'Mandate'>;
  readonly mandateHash: Hex;
  readonly allowedFields: readonly FieldName[];
  readonly mandatePolicySalt: Hex;
  readonly invoice: Invoice;
  readonly salts: Readonly<Record<FieldName, Hex>>;
}

const random32 = (): Hex => bytesToHex(randomBytes(32));

/**
 * Parses the bank policy and checks each number against the signed type it is written into: maxFee
 * is the Mandate's uint256 maxFee; mandateTtlSeconds is a positive safe integer.
 */
export function parseBankPolicy(raw: unknown): BankPolicy {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('policy must be an object');
  if (!Object.keys(raw).every((k) => k === 'allowedFields' || k === 'maxFee' || k === 'mandateTtlSeconds')) throw new Error('policy holds an undeclared property');
  const p = raw as { allowedFields?: unknown; maxFee?: unknown; mandateTtlSeconds?: unknown };
  if (!Array.isArray(p.allowedFields) || p.allowedFields.length === 0 || !p.allowedFields.every((n) => typeof n === 'string' && isFieldName(n))) {
    throw new Error('policy.allowedFields must be a non-empty list of invoice field names');
  }
  if (typeof p.maxFee !== 'string' || !/^[0-9]+$/.test(p.maxFee)) throw new Error('policy.maxFee must be a decimal string');
  if (!fitsUint('uint256', BigInt(p.maxFee))) throw new Error('policy.maxFee must fit uint256');
  if (typeof p.mandateTtlSeconds !== 'number' || !Number.isSafeInteger(p.mandateTtlSeconds) || p.mandateTtlSeconds <= 0) {
    throw new Error('policy.mandateTtlSeconds must be a positive safe integer');
  }
  return {
    allowedFields: [...new Set(p.allowedFields as FieldName[])],
    maxFee: BigInt(p.maxFee),
    mandateTtlSeconds: BigInt(p.mandateTtlSeconds),
  };
}

export function parseInvoice(raw: unknown): Invoice {
  if (typeof raw !== 'object' || raw === null) throw new Error('invoice must be an object');
  const obj = raw as Record<string, unknown>;
  for (const name of invoiceFields) {
    const v = obj[name];
    if (name === 'line_items') {
      if (!Array.isArray(v) || !v.every((x) => typeof x === 'object' && x !== null && !Array.isArray(x))) {
        throw new Error('invoice.line_items must be a list of objects');
      }
    } else if (typeof v !== 'string' || v.length === 0) {
      throw new Error(`invoice.${name} must be a non-empty string`);
    }
  }
  // An unknown key's name comes from the input, so the message does not name it.
  if (Object.keys(obj).some((k) => !isFieldName(k))) throw new Error('invoice has an unknown field');
  return obj as unknown as Invoice;
}

export interface CreateOrderDeps {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly domain: RecordDomain;
  readonly buyerAgent: Address;
  readonly bankKey: Hex;
}

/**
 * Draws the salts, commits to the invoice and the allowed fields, signs the Mandate, stores it. The
 * clock read and the expiry must lie in 0..2^63 - 1 (MAX_SECONDS), and signRecord must accept the buyer
 * and the vault's address; otherwise it throws before signing and stores nothing. The signed Mandate
 * goes through storedSigned before the write.
 */
export function createOrder(deps: CreateOrderDeps, policy: BankPolicy, invoice: Invoice): { orderId: Hex; mandateHash: Hex } {
  const orderId = random32();
  const salts = Object.fromEntries(invoiceFields.map((n) => [n, random32()])) as Record<FieldName, Hex>;
  const mandatePolicySalt = random32();
  const issuedAt = readClock(deps.clock);
  if (!withinSeconds(issuedAt + policy.mandateTtlSeconds)) throw new IntegerRangeError('Mandate.expiry is above 2^63 - 1');
  const message: Mandate = {
    orderId,
    buyerAgent: deps.buyerAgent,
    maxFee: policy.maxFee,
    allowedFieldsCommit: commitFieldSet(mandatePolicySalt, policy.allowedFields),
    recordCommitment: recordCommitment(orderId, invoice, salts),
    issuedAt,
    expiry: issuedAt + policy.mandateTtlSeconds,
  };
  const mandate = signRecord(deps.domain, 'Mandate', message, deps.bankKey);
  const mandateHash = digestOf(deps.domain, 'Mandate', mandate.message);
  const mandateJson = JSON.stringify(signedToWire('Mandate', mandate));
  storedSigned('Mandate', mandateJson);
  writeTransaction(deps.db, () => {
    deps.db
      .prepare(
        `INSERT INTO mandates (order_id, mandate_hash, mandate_json, allowed_fields, invoice_json, salts_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        orderId,
        mandateHash,
        mandateJson,
        JSON.stringify({ names: policy.allowedFields, mandatePolicySalt }),
        JSON.stringify(invoice),
        JSON.stringify(salts),
        issuedAt,
      );
  });
  return { orderId, mandateHash };
}

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

export function readOrder(db: DatabaseSync, orderId: string): StoredOrder | undefined {
  const row = db
    .prepare('SELECT order_id, mandate_hash, mandate_json, allowed_fields, invoice_json, salts_json FROM mandates WHERE order_id = ?')
    .get(orderId.toLowerCase()) as
    | { order_id: string; mandate_hash: string; mandate_json: string; allowed_fields: string; invoice_json: string; salts_json: string }
    | undefined;
  if (row === undefined) return undefined;
  // Every column is parsed with the bounds and shape its writer gives it; a row outside them throws
  // StoredRecordError, a fixed message, and is not served.
  const allowed = storedJson(row.allowed_fields) as { names?: unknown; mandatePolicySalt?: unknown };
  const salts = storedJson(row.salts_json) as Record<string, unknown>;
  if (
    typeof allowed !== 'object' || allowed === null ||
    !Array.isArray(allowed.names) || !allowed.names.every((n) => typeof n === 'string' && isFieldName(n)) ||
    typeof allowed.mandatePolicySalt !== 'string' || !BYTES32.test(allowed.mandatePolicySalt) ||
    typeof salts !== 'object' || salts === null || Array.isArray(salts) ||
    !invoiceFields.every((n) => typeof salts[n] === 'string' && BYTES32.test(salts[n] as string)) ||
    Object.keys(salts).length !== invoiceFields.length
  ) {
    throw new StoredRecordError();
  }
  let invoice: Invoice;
  try {
    invoice = parseInvoice(storedJson(row.invoice_json));
  } catch {
    throw new StoredRecordError();
  }
  return {
    orderId: row.order_id as Hex,
    mandate: storedSigned('Mandate', row.mandate_json),
    mandateHash: row.mandate_hash as Hex,
    allowedFields: allowed.names as FieldName[],
    mandatePolicySalt: allowed.mandatePolicySalt as Hex,
    invoice,
    salts: salts as Record<FieldName, Hex>,
  };
}

/** What the buyer may fetch: the signed Mandate and the allowed-field opening. No value, no value salt. */
export function mandateView(order: StoredOrder): {
  mandate: ReturnType<typeof signedToWire<'Mandate'>>;
  allowedFields: readonly FieldName[];
  mandatePolicySalt: Hex;
} {
  return {
    mandate: signedToWire('Mandate', order.mandate),
    allowedFields: order.allowedFields,
    mandatePolicySalt: order.mandatePolicySalt,
  };
}
