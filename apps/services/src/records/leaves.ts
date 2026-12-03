import {
  fieldLeaf,
  invoiceFields,
  TAG_RECORD,
  type FieldName,
  type Invoice,
  type Json,
} from '@euthyna/shared';
import { encodeAbiParameters, keccak256, type Hex } from 'viem';

// Leaf and root helpers for parties that hold only some field values.
// The shared package computes a leaf from a whole invoice and the root from a whole invoice.
// A provider receives at most two values and nine leaf hashes, so it needs the root from leaves.
// commitmentFromLeaves encodes exactly what the shared recordCommitment encodes over the leaves;
// the test suite pins the two together on the shared fixture.

export type FieldValue = string | readonly Json[];

/** One leaf from one field value, through the shared fieldLeaf, using only that field. */
export function leafFor(orderId: Hex, index: number, fieldValueSalt: Hex, value: FieldValue): Hex {
  const name = invoiceFields[index];
  if (name === undefined) throw new RangeError(`unknown field index ${index}`);
  const partial = { [name]: value } as unknown as Invoice;
  return fieldLeaf(orderId, index, fieldValueSalt, partial);
}

export function allLeaves(orderId: Hex, invoice: Invoice, salts: Readonly<Record<FieldName, Hex>>): Hex[] {
  return invoiceFields.map((name, i) => fieldLeaf(orderId, i, salts[name], invoice));
}

export function commitmentFromLeaves(orderId: Hex, leaves: readonly Hex[]): Hex {
  if (leaves.length !== invoiceFields.length) throw new RangeError(`expected ${invoiceFields.length} leaves`);
  const words = [TAG_RECORD, orderId, ...leaves];
  return keccak256(encodeAbiParameters(words.map(() => ({ type: 'bytes32' }) as const), words));
}

export function isFieldName(name: string): name is FieldName {
  return (invoiceFields as readonly string[]).includes(name);
}
