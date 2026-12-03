import { hashTypedData, parseAbiParameters, type Address, type Hex, type TypedData, type MessageDefinition } from 'viem'

export const recordTypes = {
  Mandate: parseAbiParameters(
    'bytes32 orderId, address buyerAgent, uint256 maxFee, bytes32 allowedFieldsCommit, bytes32 recordCommitment, uint64 issuedAt, uint64 expiry',
  ),
  QuoteEnvelope: parseAbiParameters(
    'bytes32 orderId, bytes32 mandateHash, address providerSigner, address payoutRecipient, uint256 fee, bytes32 requiredFieldsCommit, uint8 requiredFieldCount, uint64 quotedAt, uint64 quoteExpiry',
  ),
  OrderAcceptance: parseAbiParameters(
    'bytes32 orderId, bytes32 mandateHash, bytes32 selectedQuoteHash, bytes32 consideredQuotesRoot, uint256 agreedFee, address payoutRecipient, uint64 acceptedAt',
  ),
  ReleaseRequest: parseAbiParameters(
    'bytes32 orderId, bytes32 acceptanceHash, bytes32 requestedFieldsCommit, uint64 requestedAt',
  ),
  DeliveryAck: parseAbiParameters(
    'bytes32 orderId, bytes32 deliveryId, bytes32 releaseRequestHash, bytes32 releasedFieldsCommit, bytes32 recordCommitment, uint64 ackedAt',
  ),
  ReleaseReceipt: parseAbiParameters(
    'bytes32 orderId, bytes32 acceptanceHash, bytes32 releaseRequestHash, bytes32 deliveryId, bytes32 deliveryAckHash, bytes32 releasedFieldsCommit, uint64 authorizedAt, uint64 releasedAt',
  ),
  VerificationResult: parseAbiParameters(
    'bytes32 orderId, bytes32 releaseReceiptHash, bytes32 outcomeCommit, bool checkCompleted, uint256 invoicedFee, address payoutRecipient, uint64 completedAt',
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
export type VerificationResult = RecordMessage<'VerificationResult'>

export interface RecordDomain {
  name: 'SettlementVault'
  version: '1'
  chainId: number
  verifyingContract: Address
}

export function hashRecord<N extends RecordName>(
  domain: RecordDomain, primaryType: N, message: RecordMessage<NoInfer<N>>,
): Hex {
  return hashTypedData<TypedData, string>({ domain, types: recordTypes, primaryType, message })
}
