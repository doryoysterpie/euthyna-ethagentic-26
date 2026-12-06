import {
  hashTypedData,
  parseAbiParameters,
  type Address,
  type Hex,
  type MessageDefinition,
  type TypedData,
  zeroAddress,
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

export const recordTypes = {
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
} as const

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

export function hashRecord<N extends RecordName>(
  domain: RecordDomain,
  primaryType: N,
  message: RecordMessage<NoInfer<N>>,
): Hex {
  return hashTypedData<TypedData, string>({ domain, types: recordTypes, primaryType, message })
}
