import type { recordTypes, RecordMessage, RecordName } from './records.js'

export type Bytes<Size extends number> = Uint8Array & { readonly length: Size }

type Signed<Message> = { message: Message; signature: Bytes<65> }

type BinaryMessage<N extends RecordName> = {
  [F in (typeof recordTypes)[N][number] as F['name']]: F['type'] extends 'address'
    ? Bytes<20>
    : F['type'] extends 'bytes32'
      ? Bytes<32>
      : F['type'] extends 'bool'
        ? boolean
        : F['type'] extends 'uint8' | 'uint32'
          ? number
          : bigint
}

export interface SettlementEnvelopeV2 {
  mandate: Signed<BinaryMessage<'Mandate'>>
  winningQuote: Signed<BinaryMessage<'QuoteEnvelope'>>
  acceptance: Signed<BinaryMessage<'OrderAcceptance'>>
  releaseReceipt: Signed<BinaryMessage<'ReleaseReceipt'>>
  actionRecord: Signed<BinaryMessage<'ActionRecord'>>
}

export interface CountersignedEnvelopeV2 {
  mandate: Signed<BinaryMessage<'Mandate'>>
  releaseReceipt: Signed<BinaryMessage<'ReleaseReceipt'>>
  actionRecord: Signed<BinaryMessage<'ActionRecord'>>
  countersign: Signed<BinaryMessage<'Countersign'>>
}

export type SignedRecord<N extends RecordName> = Signed<RecordMessage<N>>
