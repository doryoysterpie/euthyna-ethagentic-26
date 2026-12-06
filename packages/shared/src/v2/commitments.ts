import { encodeAbiParameters, encodePacked, keccak256, parseAbiParameters, stringToHex, type Hex } from 'viem'
import {
  TAG_DELIVERY,
  TAG_EVIDENCE,
  TAG_FIELDS,
  TAG_OUTCOME,
  TAG_QUOTES,
  TAG_RECORD,
  TAG_VAL,
  canonicalSortedUniqueJson,
  canonicalValue,
  schemas,
  type FieldName,
  type SchemaName,
  type SchemaRecord,
} from './canonical.js'

function hashText(text: string): Hex {
  if (!text.isWellFormed()) throw new TypeError('Unpaired surrogate')
  return keccak256(stringToHex(text))
}

function hashWords(...words: Hex[]): Hex {
  return keccak256(encodeAbiParameters(words.map(() => ({ type: 'bytes32' } as const)), words))
}

export function fieldLeaf<S extends SchemaName>(
  schema: S,
  taskId: Hex,
  index: number,
  fieldValueSalt: Hex,
  record: SchemaRecord<S>,
): Hex {
  const fields = schemas[schema]
  const field = fields[index] as FieldName<S> | undefined
  if (field === undefined) throw new RangeError(`Unknown ${schema} field index`)
  return keccak256(
    encodeAbiParameters(parseAbiParameters('bytes32, bytes32, uint8, bytes32, bytes32, bytes32'), [
      TAG_VAL,
      taskId,
      index,
      hashText(field),
      fieldValueSalt,
      hashText(canonicalValue(schema, record, field)),
    ]),
  )
}

export function recordCommitment<S extends SchemaName>(
  schema: S,
  taskId: Hex,
  record: SchemaRecord<S>,
  salts: Record<FieldName<S>, Hex>,
): Hex {
  const fields = schemas[schema] as readonly FieldName<S>[]
  const leaves = fields.map((field, i) => fieldLeaf(schema, taskId, i, salts[field], record))
  return recordCommitmentFromLeaves(schema, taskId, leaves)
}

export function recordCommitmentFromLeaves<S extends SchemaName>(
  schema: S,
  taskId: Hex,
  leaves: readonly Hex[],
): Hex {
  const expected = schemas[schema].length
  if (leaves.length !== expected) {
    throw new RangeError(`Expected ${expected} record leaves for ${schema}`)
  }
  return hashWords(TAG_RECORD, taskId, ...leaves)
}

export function commitFieldSet<S extends SchemaName = SchemaName>(
  salt: Hex,
  names: readonly FieldName<S>[] | readonly string[],
): Hex {
  return hashWords(TAG_FIELDS, salt, hashText(canonicalSortedUniqueJson(names)))
}

export const MATCH = 1
export const MISMATCH = 2
export const RELEASE_WITHDRAWAL = 3
export const HOLD_WITHDRAWAL = 4
export const DRAFT_WRITTEN = 5
export type VerdictCode =
  | typeof MATCH
  | typeof MISMATCH
  | typeof RELEASE_WITHDRAWAL
  | typeof HOLD_WITHDRAWAL
  | typeof DRAFT_WRITTEN

export function isValidVerdictCode(verdictCode: number): verdictCode is VerdictCode {
  return Number.isInteger(verdictCode) && verdictCode >= MATCH && verdictCode <= DRAFT_WRITTEN
}

export function assertValidVerdictCode(verdictCode: number): asserts verdictCode is VerdictCode {
  if (!isValidVerdictCode(verdictCode)) throw new RangeError(`Invalid verdictCode: ${verdictCode}`)
}

export function outcomeCommit(taskId: Hex, resultOutcomeSalt: Hex, verdictCode: VerdictCode): Hex {
  assertValidVerdictCode(verdictCode)
  return keccak256(
    encodeAbiParameters(parseAbiParameters('bytes32, bytes32, bytes32, uint8'), [
      TAG_OUTCOME,
      taskId,
      resultOutcomeSalt,
      verdictCode,
    ]),
  )
}

export function consideredQuotesRoot(quoteHashes: readonly Hex[]): Hex {
  const sorted = quoteHashes.map(hash => hash.toLowerCase() as Hex).sort()
  return hashWords(TAG_QUOTES, keccak256(encodePacked(['bytes32[]'], [sorted])))
}

export function deliveryId(taskId: Hex, releaseRequestHash: Hex): Hex {
  return hashWords(TAG_DELIVERY, taskId, releaseRequestHash)
}

export function humanRoleHash(roleName: string): Hex {
  return hashText(roleName)
}

export function draftArtifactHash(draft: string): Hex {
  return hashText(draft)
}

export function registerEntryHash(name: string, role: string, status: string, asOfDate: bigint): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters('bytes32, bytes32, bytes32, uint64'), [
      hashText(name),
      hashText(role),
      hashText(status),
      asOfDate,
    ]),
  )
}

export function evidenceBundleHash(
  taskId: Hex,
  mandateHash: Hex,
  winningQuoteHash: Hex,
  acceptanceHash: Hex,
  releaseReceiptHash: Hex,
  actionRecordHash: Hex,
  countersignHash: Hex,
): Hex {
  return hashWords(
    TAG_EVIDENCE,
    taskId,
    mandateHash,
    winningQuoteHash,
    acceptanceHash,
    releaseReceiptHash,
    actionRecordHash,
    countersignHash,
  )
}
