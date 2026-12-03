import type { FieldName } from './canonical.js'
import type { VerdictCode } from './commitments.js'
import type { recordTypes, RecordDomain, RecordMessage, RecordName } from './records.js'
import type { Hex } from 'viem'

export type Bytes<Size extends number> = Uint8Array & { readonly length: Size }

type Signed<Message> = { message: Message, signature: Bytes<65> }

type BinaryMessage<N extends RecordName> = {
  [F in typeof recordTypes[N][number] as F['name']]:
    F['type'] extends 'address' ? Bytes<20> :
    F['type'] extends 'bytes32' ? Bytes<32> :
    F['type'] extends 'bool' ? boolean :
    F['type'] extends 'uint8' ? number : bigint
}

export interface SettlementEnvelope {
  mandate: Signed<BinaryMessage<'Mandate'>>
  winningQuote: Signed<BinaryMessage<'QuoteEnvelope'>>
  acceptance: Signed<BinaryMessage<'OrderAcceptance'>>
  releaseReceipt: Signed<BinaryMessage<'ReleaseReceipt'>>
  result: Signed<BinaryMessage<'VerificationResult'>>
}

type QuoteOpening = { requiredNames: readonly FieldName[], quoteFieldsSalt: Hex }

export interface AuditBundle {
  records: {
    mandate: Signed<RecordMessage<'Mandate'>>
    alpha: Signed<RecordMessage<'QuoteEnvelope'>>
    beta: Signed<RecordMessage<'QuoteEnvelope'>>
    acceptance: Signed<RecordMessage<'OrderAcceptance'>>
    releaseRequest: Signed<RecordMessage<'ReleaseRequest'>>
    deliveryAck: Signed<RecordMessage<'DeliveryAck'>>
    releaseReceipt: Signed<RecordMessage<'ReleaseReceipt'>>
    result: Signed<RecordMessage<'VerificationResult'>>
  }
  openings: {
    mandate: { allowedNames: readonly FieldName[], mandatePolicySalt: Hex }
    alpha: QuoteOpening
    beta: QuoteOpening
    result: { verdictCode: VerdictCode, resultOutcomeSalt: Hex }
  }
  domain: RecordDomain
  decisionRationale: string
}
