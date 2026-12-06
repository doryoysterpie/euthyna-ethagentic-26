import type { FieldName } from '@euthyna/shared';
import type { Hex } from 'viem';
import { withinSeconds } from '../clock.ts';
import { isFieldName, type FieldValue } from '../records/leaves.ts';
import { fitsUint, WireError } from '../records/wire.ts';

// The parsers for what a provider stores beside its signed records: the quote policy and the
// delivered fields. The store (store.ts) runs them on every write and every read, and the routes
// (service.ts) run them on every request, so the store never holds what a request could not carry.

export interface QuotePolicy {
  /** Fee in token base units. */
  readonly fee: bigint;
  readonly requiredFields: readonly FieldName[];
  readonly quoteTtlSeconds: bigint;
}

/** The fields the provider's check reads; a quote policy must require every one of them. */
export const CHECK_INPUTS: readonly FieldName[] = ['vendor_id', 'payee_account_ref'];

/**
 * Parses a quote policy and checks every numeric field against the signed type it is written into:
 * fee is the QuoteEnvelope's uint256 fee; quoteTtlSeconds is a positive safe integer. With `now`
 * given, now (the quotedAt) and quoteExpiry = now + quoteTtlSeconds must both lie in
 * MIN_SECONDS..MAX_SECONDS, checked before anything is signed.
 */
export function parseQuotePolicy(raw: unknown, now?: bigint): QuotePolicy {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('policy must be an object');
  const p = raw as { fee?: unknown; requiredFields?: unknown; quoteTtlSeconds?: unknown };
  if (typeof p.fee !== 'string' || !/^[0-9]+$/.test(p.fee)) throw new Error('policy.fee must be a decimal string');
  if (!fitsUint('uint256', BigInt(p.fee))) throw new Error('policy.fee must fit uint256');
  if (!Array.isArray(p.requiredFields) || p.requiredFields.length === 0 || !p.requiredFields.every((n) => typeof n === 'string' && isFieldName(n))) {
    throw new Error('policy.requiredFields must be a non-empty list of invoice field names');
  }
  if (!CHECK_INPUTS.every((n) => (p.requiredFields as string[]).includes(n))) {
    throw new Error(`policy.requiredFields must include every check input: ${CHECK_INPUTS.join(', ')}`);
  }
  if (typeof p.quoteTtlSeconds !== 'number' || !Number.isSafeInteger(p.quoteTtlSeconds) || p.quoteTtlSeconds <= 0) {
    throw new Error('policy.quoteTtlSeconds must be a positive safe integer');
  }
  if (now !== undefined && !withinSeconds(now)) throw new Error('policy clock must be within the supported range');
  if (now !== undefined && !withinSeconds(now + BigInt(p.quoteTtlSeconds))) {
    throw new Error('policy.quoteTtlSeconds must keep quoteExpiry at or below 2^63 - 1');
  }
  return {
    fee: BigInt(p.fee),
    requiredFields: [...new Set(p.requiredFields as FieldName[])],
    quoteTtlSeconds: BigInt(p.quoteTtlSeconds),
  };
}

/** The quote policy in the form it is stored and printed: the fee as a decimal string. */
export interface QuotePolicyText {
  readonly fee: string;
  readonly requiredFields: readonly FieldName[];
  readonly quoteTtlSeconds: number;
}

/** The stored and printed form of a parsed policy; parseQuotePolicy reads it back as the same policy. */
export function quotePolicyText(p: QuotePolicy): QuotePolicyText {
  return { fee: p.fee.toString(), requiredFields: [...p.requiredFields], quoteTtlSeconds: Number(p.quoteTtlSeconds) };
}

export interface DeliveredField {
  readonly index: number;
  readonly name: FieldName;
  readonly value: FieldValue;
  readonly fieldValueSalt: Hex;
}

/** The delivered fields of a /deliver body, and of a stored delivery: a non-empty list of index, name, value and salt. */
export function parseFields(raw: unknown): DeliveredField[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new WireError('fields must be a non-empty list');
  return raw.map((f) => {
    const x = f as Record<string, unknown>;
    if (typeof x.index !== 'number' || typeof x.name !== 'string' || !isFieldName(x.name)) throw new WireError('bad field');
    if (typeof x.fieldValueSalt !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(x.fieldValueSalt)) throw new WireError('bad salt');
    if (typeof x.value !== 'string' && !Array.isArray(x.value)) throw new WireError('bad value');
    return { index: x.index, name: x.name, value: x.value as FieldValue, fieldValueSalt: x.fieldValueSalt as Hex };
  });
}

