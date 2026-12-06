import {
  hashTypedData,
  parseAbiParameters,
  type Address,
  type Hex,
  type MessageDefinition,
  type TypedData,
  zeroAddress,
  zeroHash,
} from 'viem'

export const FAMILY_PURCHASING = 1
export const FAMILY_SCREENING = 2
export const FAMILY_REPORTING = 3
export type FamilyCode = typeof FAMILY_PURCHASING | typeof FAMILY_SCREENING | typeof FAMILY_REPORTING

export function isValidFamily(family: number): family is FamilyCode {
  return family === FAMILY_PURCHASING || family === FAMILY_SCREENING || family === FAMILY_REPORTING
}

export function assertValidFamily(family: number): asserts family is FamilyCode {
  if (!isValidFamily(family)) throw new RangeError(`Invalid agent family: ${family}`)
}

export function assertMandateFeeForFamily(family: number, maxFee: bigint): void {
  assertValidFamily(family)
  if (family !== FAMILY_PURCHASING && maxFee !== 0n) {
    throw new RangeError(`Non-zero maxFee is refused for family ${family}`)
  }
}

export function assertActionFeeAndRecipientForFamily(
  family: number,
  invoicedFee: bigint,
  payoutRecipient: Address,
): void {
  assertValidFamily(family)
  if (family !== FAMILY_PURCHASING && (invoicedFee !== 0n || payoutRecipient.toLowerCase() !== zeroAddress)) {
    throw new RangeError(`Non-zero invoicedFee or payoutRecipient is refused for family ${family}`)
  }
}

export function assertArtifactHashForFamily(family: number, artifactHash: Hex): void {
  assertValidFamily(family)
  if (family !== FAMILY_REPORTING && artifactHash.toLowerCase() !== zeroHash) {
    throw new RangeError(`Non-zero artifactHash is refused for family ${family}`)
  }
}

export const REFUSAL_BAD_SIGNATURE = 1
export const REFUSAL_UNKNOWN_MANDATE = 2
export const REFUSAL_BINDING_MISMATCH = 3
export const REFUSAL_OPENING_MISMATCH = 4
export const REFUSAL_FIELD_NOT_PERMITTED = 5
export const REFUSAL_FIELD_SET_MISMATCH = 6
export const REFUSAL_LIMIT_EXCEEDED = 7
export const REFUSAL_FEE_MISMATCH = 8
export const REFUSAL_RECIPIENT_MISMATCH = 9
export const REFUSAL_TIMESTAMP_ORDER = 10
export const REFUSAL_QUOTE_EXPIRED = 11
export const REFUSAL_MANDATE_EXPIRED = 12
export const REFUSAL_ORDER_RESERVED = 13

export const RELEASE_REFUSAL_REASON_CODES = {
  BAD_SIGNATURE: REFUSAL_BAD_SIGNATURE,
  UNKNOWN_MANDATE: REFUSAL_UNKNOWN_MANDATE,
  BINDING_MISMATCH: REFUSAL_BINDING_MISMATCH,
  OPENING_MISMATCH: REFUSAL_OPENING_MISMATCH,
  FIELD_NOT_PERMITTED: REFUSAL_FIELD_NOT_PERMITTED,
  FIELD_SET_MISMATCH: REFUSAL_FIELD_SET_MISMATCH,
  LIMIT_EXCEEDED: REFUSAL_LIMIT_EXCEEDED,
  FEE_MISMATCH: REFUSAL_FEE_MISMATCH,
  RECIPIENT_MISMATCH: REFUSAL_RECIPIENT_MISMATCH,
  TIMESTAMP_ORDER: REFUSAL_TIMESTAMP_ORDER,
  QUOTE_EXPIRED: REFUSAL_QUOTE_EXPIRED,
  MANDATE_EXPIRED: REFUSAL_MANDATE_EXPIRED,
  ORDER_RESERVED: REFUSAL_ORDER_RESERVED,
} as const

export type ReleaseRefusalReason = keyof typeof RELEASE_REFUSAL_REASON_CODES
export type ReleaseRefusalReasonCode = (typeof RELEASE_REFUSAL_REASON_CODES)[ReleaseRefusalReason]

export function isValidRefusalReasonCode(reasonCode: number): reasonCode is ReleaseRefusalReasonCode {
  return Number.isInteger(reasonCode) && reasonCode >= REFUSAL_BAD_SIGNATURE && reasonCode <= REFUSAL_ORDER_RESERVED
}

export function assertValidRefusalReasonCode(reasonCode: number): asserts reasonCode is ReleaseRefusalReasonCode {
  if (!isValidRefusalReasonCode(reasonCode)) throw new RangeError(`Invalid ReleaseRefusal reasonCode: ${reasonCode}`)
}

function freezeRecordTypeMap<T extends Record<string, readonly { readonly type: string; readonly name: string }[]>>(
  map: T,
): T {
  for (const params of Object.values(map)) {
    for (const field of params) Object.freeze(field)
    Object.freeze(params)
  }
  return Object.freeze(map)
}

export const recordTypes = freezeRecordTypeMap({
  Mandate: parseAbiParameters(
    'bytes32 taskId, uint8 family, address agent, bytes32 humanRoleHash, uint256 maxFee, bytes32 allowedFieldsCommit, uint32 maxItems, uint32 maxItemsPerHour, bool countersignRequired, bytes32 recordCommitment, uint64 issuedAt, uint64 expiry',
  ),
  QuoteEnvelope: parseAbiParameters(
    'bytes32 taskId, bytes32 mandateHash, address providerSigner, address payoutRecipient, uint256 fee, bytes32 requiredFieldsCommit, uint8 requiredFieldCount, uint64 quotedAt, uint64 quoteExpiry',
  ),
  OrderAcceptance: parseAbiParameters(
    'bytes32 taskId, bytes32 mandateHash, bytes32 selectedQuoteHash, bytes32 consideredQuotesRoot, uint256 agreedFee, address payoutRecipient, uint64 acceptedAt',
  ),
  ReleaseRequest: parseAbiParameters(
    'bytes32 taskId, bytes32 parentHash, bytes32 requestedFieldsCommit, uint32 itemCount, uint64 requestedAt',
  ),
  DeliveryAck: parseAbiParameters(
    'bytes32 taskId, bytes32 deliveryId, bytes32 releaseRequestHash, bytes32 releasedFieldsCommit, bytes32 recordCommitment, uint64 ackedAt',
  ),
  ReleaseReceipt: parseAbiParameters(
    'bytes32 taskId, bytes32 parentHash, bytes32 releaseRequestHash, bytes32 deliveryId, bytes32 deliveryAckHash, bytes32 releasedFieldsCommit, bytes32 approvalHash, uint64 authorizedAt, uint64 releasedAt',
  ),
  ActionRecord: parseAbiParameters(
    'bytes32 taskId, bytes32 releaseReceiptHash, bytes32 outcomeCommit, bytes32 artifactHash, bool checkCompleted, uint256 invoicedFee, address payoutRecipient, uint64 completedAt',
  ),
  Countersign: parseAbiParameters(
    'bytes32 taskId, bytes32 actionRecordHash, bytes32 registerEntryHash, uint64 signedAt',
  ),
  ReleaseApproval: parseAbiParameters(
    'bytes32 taskId, bytes32 releaseRequestHash, uint32 approvedItems, uint64 approvedAt',
  ),
  ReleaseRefusal: parseAbiParameters(
    'bytes32 taskId, bytes32 releaseRequestHash, uint8 reasonCode, uint64 refusedAt',
  ),
} as const)

export type RecordName = keyof typeof recordTypes
type Messages = { [N in RecordName]: MessageDefinition<typeof recordTypes, N>['message'] }
export type RecordMessage<N extends RecordName> = Messages[N]
export type Mandate = RecordMessage<'Mandate'>
export type QuoteEnvelope = RecordMessage<'QuoteEnvelope'>
export type OrderAcceptance = RecordMessage<'OrderAcceptance'>
export type ReleaseRequest = RecordMessage<'ReleaseRequest'>
export type DeliveryAck = RecordMessage<'DeliveryAck'>
export type ReleaseReceipt = RecordMessage<'ReleaseReceipt'>
export type ActionRecord = RecordMessage<'ActionRecord'>
export type Countersign = RecordMessage<'Countersign'>
export type ReleaseApproval = RecordMessage<'ReleaseApproval'>
export type ReleaseRefusal = RecordMessage<'ReleaseRefusal'>

export interface RecordDomain {
  name: 'EvidenceVault'
  version: '1'
  chainId: number
  verifyingContract: Address
}

/** Fixed placeholder verifyingContract and chainId used by offline fixtures. */
export const FIXTURE_CHAIN_ID = 31337
export const FIXTURE_VERIFYING_CONTRACT: Address = '0x5FbDB2315678afecb367f032d93F642f64180aa3'
export const FIXTURE_DOMAIN: RecordDomain = {
  name: 'EvidenceVault',
  version: '1',
  chainId: FIXTURE_CHAIN_ID,
  verifyingContract: FIXTURE_VERIFYING_CONTRACT,
}

export interface CheckedRecord<N extends RecordName> {
  domain: RecordDomain
  types: { readonly [K in N]: (typeof recordTypes)[N] }
  primaryType: N
  message: RecordMessage<N>
  digest: Hex
}

const declaredFieldSets = Object.fromEntries(
  (Object.keys(recordTypes) as RecordName[]).map(name => [
    name,
    new Set(recordTypes[name].map(field => field.name)),
  ]),
) as Record<RecordName, Set<string>>

const MAX_UINT8 = 0xff
const MAX_UINT32 = 0xffffffff
const MAX_UINT64 = 0xffffffffffffffffn
const MAX_UINT256 = (1n << 256n) - 1n
const BYTES32_PATTERN = /^0x[0-9a-fA-F]{64}$/
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/

export const expectedRecordKeysByFamily: Readonly<Record<FamilyCode, readonly string[]>> = Object.freeze({
  [FAMILY_PURCHASING]: Object.freeze([
    'mandate',
    'alpha',
    'beta',
    'acceptance',
    'releaseRequest',
    'deliveryAck',
    'releaseReceipt',
    'actionRecord',
  ]),
  [FAMILY_SCREENING]: Object.freeze([
    'mandate',
    'releaseRequest',
    'deliveryAck',
    'releaseReceipt',
    'actionRecord',
    'countersign',
  ]),
  [FAMILY_REPORTING]: Object.freeze([
    'mandate',
    'releaseRequest',
    'deliveryAck',
    'releaseReceipt',
    'actionRecord',
    'countersign',
  ]),
})

export function assertExactRecordKeys<N extends RecordName>(
  primaryType: N,
  message: Record<string, unknown>,
): asserts message is RecordMessage<N> {
  const expected = declaredFieldSets[primaryType]
  const keys = Object.keys(message)
  for (const key of keys) {
    if (!expected.has(key)) throw new TypeError(`Undeclared ${primaryType} field: ${key}`)
  }
  for (const key of expected) {
    if (!Object.hasOwn(message, key)) throw new TypeError(`Missing ${primaryType} field: ${key}`)
  }
}

export function assertSignedEnvelopeKeys<N extends RecordName>(
  primaryType: N,
  envelope: Record<string, unknown>,
): void {
  const keys = Object.keys(envelope)
  if (keys.length !== 2 || !Object.hasOwn(envelope, 'message') || !Object.hasOwn(envelope, 'signature')) {
    throw new TypeError(`Undeclared or missing key on signed ${primaryType} envelope`)
  }
  const msg = envelope.message
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    throw new TypeError(`Invalid message object on signed ${primaryType} envelope`)
  }
  assertExactRecordKeys(primaryType, msg as Record<string, unknown>)
}

export function assertBundleRecordKeys(
  family: number,
  records: Record<string, unknown>,
  options: { countersignRequired?: boolean; approvalPresent?: boolean } = {},
): void {
  assertValidFamily(family)
  const countersignRequired = options.countersignRequired ?? family !== FAMILY_PURCHASING
  const approvalPresent = options.approvalPresent ?? false
  const required = new Set<string>(expectedRecordKeysByFamily[family])
  if (!countersignRequired) required.delete('countersign')
  if (countersignRequired) required.add('countersign')
  if (approvalPresent) required.add('releaseApproval')

  for (const key of Object.keys(records)) {
    if (!required.has(key)) {
      throw new TypeError(`Unexpected record entry for family ${family}: ${key}`)
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(records, key)) {
      throw new TypeError(`Missing record entry for family ${family}: ${key}`)
    }
  }
}

export function assertReleaseRequestOpeningKeys(opening: Record<string, unknown>): void {
  if (Object.hasOwn(opening, 'requestFieldsSalt')) {
    throw new TypeError('Deprecated opening key requestFieldsSalt is refused; use quoteFieldsSalt')
  }
  const keys = Object.keys(opening)
  if (
    keys.length !== 2 ||
    !Object.hasOwn(opening, 'requestedNames') ||
    !Object.hasOwn(opening, 'quoteFieldsSalt')
  ) {
    throw new TypeError('ReleaseRequest opening must have exact keys requestedNames and quoteFieldsSalt')
  }
}

export function parseJsonSafeUint(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`Expected JSON integer for ${fieldName}, got ${typeof value}`)
  }
  return value
}

export function parseRecordMessageFromJson<N extends RecordName>(
  primaryType: N,
  raw: Record<string, unknown>,
): RecordMessage<N> {
  assertExactRecordKeys(primaryType, raw)
  const rawFields = raw as unknown as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const field of recordTypes[primaryType]) {
    const value = rawFields[field.name]
    if (field.type === 'uint8') {
      const n = parseJsonSafeUint(value, `${primaryType}.${field.name}`)
      if (n > MAX_UINT8) throw new RangeError(`${primaryType}.${field.name} exceeds uint8`)
      out[field.name] = n
    } else if (field.type === 'uint32') {
      const n = parseJsonSafeUint(value, `${primaryType}.${field.name}`)
      if (n > MAX_UINT32) throw new RangeError(`${primaryType}.${field.name} exceeds uint32`)
      out[field.name] = n
    } else if (field.type === 'uint64' || field.type === 'uint256') {
      const n = parseJsonSafeUint(value, `${primaryType}.${field.name}`)
      out[field.name] = BigInt(n)
    } else if (field.type === 'bool') {
      if (typeof value !== 'boolean') {
        throw new TypeError(`Expected boolean for ${primaryType}.${field.name}`)
      }
      out[field.name] = value
    } else {
      out[field.name] = value
    }
  }
  return out as RecordMessage<N>
}

function assertRecordFieldValues<N extends RecordName>(
  primaryType: N,
  message: Record<string, unknown>,
): void {
  for (const field of recordTypes[primaryType]) {
    const value = message[field.name]
    if (field.type === 'uint8') {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_UINT8) {
        throw new TypeError(`Invalid uint8 value for ${primaryType}.${field.name}`)
      }
    } else if (field.type === 'uint32') {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
        throw new TypeError(`Invalid uint32 value for ${primaryType}.${field.name}`)
      }
    } else if (field.type === 'uint64') {
      if (typeof value !== 'bigint' || value < 0n || value > MAX_UINT64) {
        throw new TypeError(`Invalid uint64 value for ${primaryType}.${field.name}`)
      }
    } else if (field.type === 'uint256') {
      if (typeof value !== 'bigint' || value < 0n || value > MAX_UINT256) {
        throw new TypeError(`Invalid uint256 value for ${primaryType}.${field.name}`)
      }
    } else if (field.type === 'bool') {
      if (typeof value !== 'boolean') {
        throw new TypeError(`Invalid bool value for ${primaryType}.${field.name}`)
      }
    } else if (field.type === 'bytes32') {
      if (typeof value !== 'string' || !BYTES32_PATTERN.test(value)) {
        throw new TypeError(`Invalid bytes32 value for ${primaryType}.${field.name}`)
      }
    } else if (field.type === 'address') {
      if (typeof value !== 'string' || !ADDRESS_PATTERN.test(value)) {
        throw new TypeError(`Invalid address value for ${primaryType}.${field.name}`)
      }
    }
  }
}

function hashRecord<N extends RecordName>(
  domain: RecordDomain,
  primaryType: N,
  message: RecordMessage<NoInfer<N>>,
): Hex {
  return hashTypedData<TypedData, string>({ domain, types: recordTypes, primaryType, message })
}

function sameTaskIdBytes(a: Hex, b: Hex): boolean {
  if (!BYTES32_PATTERN.test(a) || !BYTES32_PATTERN.test(b)) {
    throw new TypeError('Expected 32-byte hex taskId')
  }
  return a.toLowerCase() === b.toLowerCase()
}

function buildChecked<N extends RecordName>(
  domain: RecordDomain,
  primaryType: N,
  message: RecordMessage<NoInfer<N>>,
): CheckedRecord<N> {
  assertExactRecordKeys(primaryType, message as unknown as Record<string, unknown>)
  assertRecordFieldValues(primaryType, message as unknown as Record<string, unknown>)
  const frozenDomain = Object.freeze({ ...domain }) as RecordDomain
  const frozenMessage = Object.freeze({ ...(message as unknown as Record<string, unknown>) }) as RecordMessage<N>
  const frozenFields = Object.freeze(recordTypes[primaryType].map(f => Object.freeze({ ...f })))
  const types = Object.freeze({ [primaryType]: frozenFields }) as unknown as {
    readonly [K in N]: (typeof recordTypes)[N]
  }
  const digest = hashRecord(frozenDomain, primaryType, frozenMessage as RecordMessage<NoInfer<N>>)
  return Object.freeze({ domain: frozenDomain, types, primaryType, message: frozenMessage, digest })
}

/**
 * Checks Mandate invariants (valid family and family-scoped maxFee) and computes its EIP-712 digest.
 * Checked builders validate record fields and Mandate constraints only; they do not verify ECDSA
 * signatures (Stage 1 checks the Mandate signature against the manifest).
 */
export function buildMandate(domain: RecordDomain, message: Mandate): CheckedRecord<'Mandate'> {
  assertExactRecordKeys('Mandate', message as unknown as Record<string, unknown>)
  assertValidFamily(message.family)
  assertMandateFeeForFamily(message.family, message.maxFee)
  return buildChecked(domain, 'Mandate', message)
}

/**
 * Checks a QuoteEnvelope against the Mandate message (family === 1 and byte-equal taskId).
 * Does not check signatures; Stage 1 checks the Mandate signature against the manifest and the quote signer.
 */
export function buildQuoteEnvelope(
  domain: RecordDomain,
  mandate: Mandate,
  message: QuoteEnvelope,
): CheckedRecord<'QuoteEnvelope'> {
  assertExactRecordKeys('Mandate', mandate as unknown as Record<string, unknown>)
  assertExactRecordKeys('QuoteEnvelope', message as unknown as Record<string, unknown>)
  assertValidFamily(mandate.family)
  if (mandate.family !== FAMILY_PURCHASING) {
    throw new RangeError(`QuoteEnvelope is only valid for family 1 (purchasing), got ${mandate.family}`)
  }
  if (!sameTaskIdBytes(message.taskId, mandate.taskId)) {
    throw new RangeError('QuoteEnvelope taskId does not match Mandate taskId')
  }
  return buildChecked(domain, 'QuoteEnvelope', message)
}

/**
 * Checks an OrderAcceptance against the Mandate message (family === 1 and byte-equal taskId).
 * Does not check signatures; Stage 1 checks the Mandate signature against the manifest and the agent signer.
 */
export function buildOrderAcceptance(
  domain: RecordDomain,
  mandate: Mandate,
  message: OrderAcceptance,
): CheckedRecord<'OrderAcceptance'> {
  assertExactRecordKeys('Mandate', mandate as unknown as Record<string, unknown>)
  assertExactRecordKeys('OrderAcceptance', message as unknown as Record<string, unknown>)
  assertValidFamily(mandate.family)
  if (mandate.family !== FAMILY_PURCHASING) {
    throw new RangeError(`OrderAcceptance is only valid for family 1 (purchasing), got ${mandate.family}`)
  }
  if (!sameTaskIdBytes(message.taskId, mandate.taskId)) {
    throw new RangeError('OrderAcceptance taskId does not match Mandate taskId')
  }
  return buildChecked(domain, 'OrderAcceptance', message)
}

export function buildReleaseRequest(domain: RecordDomain, message: ReleaseRequest): CheckedRecord<'ReleaseRequest'> {
  return buildChecked(domain, 'ReleaseRequest', message)
}

export function buildDeliveryAck(domain: RecordDomain, message: DeliveryAck): CheckedRecord<'DeliveryAck'> {
  return buildChecked(domain, 'DeliveryAck', message)
}

export function buildReleaseReceipt(domain: RecordDomain, message: ReleaseReceipt): CheckedRecord<'ReleaseReceipt'> {
  return buildChecked(domain, 'ReleaseReceipt', message)
}

export function verifyReceiptChain(
  domain: RecordDomain,
  requestParentHash: Hex,
  receipts: readonly ReleaseReceipt[],
  actionReleaseReceiptHash: Hex,
): readonly CheckedRecord<'ReleaseReceipt'>[] {
  if (receipts.length === 0) {
    throw new RangeError('ReleaseReceipt chain must contain at least one receipt')
  }
  const checked: CheckedRecord<'ReleaseReceipt'>[] = []
  let expectedParent = requestParentHash
  for (let i = 0; i < receipts.length; i++) {
    const built = buildReleaseReceipt(domain, receipts[i]!)
    if (built.message.parentHash.toLowerCase() !== expectedParent.toLowerCase()) {
      throw new RangeError(`ReleaseReceipt chain break at index ${i}: expected parentHash ${expectedParent}`)
    }
    checked.push(built)
    expectedParent = built.digest
  }
  if (expectedParent.toLowerCase() !== actionReleaseReceiptHash.toLowerCase()) {
    throw new RangeError(`ActionRecord releaseReceiptHash must match last receipt ${expectedParent}`)
  }
  return Object.freeze(checked)
}

/**
 * Checks an ActionRecord against the Mandate message (valid family, byte-equal taskId,
 * family-scoped fee/recipient and artifactHash). Does not check signatures; Stage 1 checks
 * the Mandate signature against the manifest and the ActionRecord signer.
 */
export function buildActionRecord(
  domain: RecordDomain,
  mandate: Mandate,
  message: ActionRecord,
): CheckedRecord<'ActionRecord'> {
  assertExactRecordKeys('Mandate', mandate as unknown as Record<string, unknown>)
  assertExactRecordKeys('ActionRecord', message as unknown as Record<string, unknown>)
  assertValidFamily(mandate.family)
  if (!sameTaskIdBytes(message.taskId, mandate.taskId)) {
    throw new RangeError('ActionRecord taskId does not match Mandate taskId')
  }
  assertActionFeeAndRecipientForFamily(mandate.family, message.invoicedFee, message.payoutRecipient)
  assertArtifactHashForFamily(mandate.family, message.artifactHash)
  return buildChecked(domain, 'ActionRecord', message)
}

export function buildCountersign(domain: RecordDomain, message: Countersign): CheckedRecord<'Countersign'> {
  return buildChecked(domain, 'Countersign', message)
}

export function buildReleaseApproval(
  domain: RecordDomain,
  message: ReleaseApproval,
): CheckedRecord<'ReleaseApproval'> {
  return buildChecked(domain, 'ReleaseApproval', message)
}

export function buildReleaseRefusal(
  domain: RecordDomain,
  message: ReleaseRefusal,
): CheckedRecord<'ReleaseRefusal'> {
  assertExactRecordKeys('ReleaseRefusal', message as unknown as Record<string, unknown>)
  assertValidRefusalReasonCode(message.reasonCode)
  return buildChecked(domain, 'ReleaseRefusal', message)
}
