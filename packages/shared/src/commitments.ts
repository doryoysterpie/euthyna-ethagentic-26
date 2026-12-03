import { encodeAbiParameters, encodePacked, keccak256, parseAbiParameters, type Hex } from 'viem'
import {
  TAG_DELIVERY, TAG_EVIDENCE, TAG_FIELDS, TAG_OUTCOME, TAG_QUOTES, TAG_RECORD, TAG_VAL,
  canonicalSortedUniqueJson, canonicalValue, hashText, invoiceFields, type FieldName, type Invoice,
} from './canonical.js'

function hashWords(...words: Hex[]): Hex {
  return keccak256(encodeAbiParameters(words.map(() => ({ type: 'bytes32' } as const)), words))
}

export function fieldLeaf(orderId: Hex, index: number, fieldValueSalt: Hex, invoice: Invoice): Hex {
  const field = invoiceFields[index]
  if (field === undefined) throw new RangeError('Unknown invoice field index')
  return keccak256(encodeAbiParameters(
    parseAbiParameters('bytes32, bytes32, uint8, bytes32, bytes32, bytes32'),
    [TAG_VAL, orderId, index, hashText(field), fieldValueSalt, hashText(canonicalValue(invoice, field))],
  ))
}

export function recordCommitment(orderId: Hex, invoice: Invoice, salts: Record<FieldName, Hex>): Hex {
  const leaves = invoiceFields.map((field, i) => fieldLeaf(orderId, i, salts[field], invoice))
  return recordCommitmentFromLeaves(orderId, leaves)
}

export function recordCommitmentFromLeaves(orderId: Hex, leaves: readonly Hex[]): Hex {
  if (leaves.length !== invoiceFields.length) throw new RangeError('Expected nine record leaves')
  return hashWords(TAG_RECORD, orderId, ...leaves)
}

export function commitFieldSet(salt: Hex, names: readonly FieldName[]): Hex {
  return hashWords(TAG_FIELDS, salt, hashText(canonicalSortedUniqueJson(names)))
}

export const MATCH = 1
export const MISMATCH = 2
export type VerdictCode = typeof MATCH | typeof MISMATCH

export function outcomeCommit(orderId: Hex, resultOutcomeSalt: Hex, verdictCode: VerdictCode): Hex {
  return keccak256(encodeAbiParameters(
    parseAbiParameters('bytes32, bytes32, bytes32, uint8'),
    [TAG_OUTCOME, orderId, resultOutcomeSalt, verdictCode],
  ))
}

export function consideredQuotesRoot(quoteHashes: readonly Hex[]): Hex {
  const sorted = quoteHashes.map(hash => hash.toLowerCase() as Hex).sort()
  return hashWords(TAG_QUOTES, keccak256(encodePacked(['bytes32[]'], [sorted])))
}

export function deliveryId(orderId: Hex, releaseRequestHash: Hex): Hex {
  return hashWords(TAG_DELIVERY, orderId, releaseRequestHash)
}

export function evidenceBundleHash(
  orderId: Hex, mandateHash: Hex, winningQuoteHash: Hex, acceptanceHash: Hex,
  releaseReceiptHash: Hex, resultHash: Hex,
): Hex {
  return hashWords(TAG_EVIDENCE, orderId, mandateHash, winningQuoteHash, acceptanceHash,
    releaseReceiptHash, resultHash)
}
