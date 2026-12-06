import type {
  ActionRecord,
  Bytes,
  CheckedRecord,
  Countersign,
  CountersignedEnvelopeV2,
  DeliveryAck,
  FamilyCode,
  Mandate,
  OrderAcceptance,
  QuoteEnvelope,
  RecordDomain,
  RecordName,
  ReleaseApproval,
  ReleaseReceipt,
  ReleaseRefusal,
  ReleaseRefusalReason,
  ReleaseRefusalReasonCode,
  ReleaseRequest,
  SettlementEnvelopeV2,
  TaskTimestamps,
  VerdictCode,
} from '../../src/v2/index.js'
import { buildActionRecord, buildMandate, buildReleaseRefusal } from '@euthyna/shared/v2'

type Assert<T extends true> = T
type Leaves<T> = T extends Uint8Array ? number : T extends object ? { [K in keyof T]: Leaves<T[K]> }[keyof T] : T

type NoStringsSettlement = Assert<Extract<Leaves<SettlementEnvelopeV2>, string> extends never ? true : false>
type NoStringsCountersigned = Assert<Extract<Leaves<CountersignedEnvelopeV2>, string> extends never ? true : false>
type SettlementSignatures = SettlementEnvelopeV2[keyof SettlementEnvelopeV2]['signature']
type CountersignedSignatures = CountersignedEnvelopeV2[keyof CountersignedEnvelopeV2]['signature']
type SignatureWidth = Assert<
  SettlementSignatures extends Bytes<65> ? (CountersignedSignatures extends Bytes<65> ? true : false) : false
>

type AllTenRecords = Assert<
  RecordName extends
    | 'Mandate'
    | 'QuoteEnvelope'
    | 'OrderAcceptance'
    | 'ReleaseRequest'
    | 'DeliveryAck'
    | 'ReleaseReceipt'
    | 'ActionRecord'
    | 'Countersign'
    | 'ReleaseApproval'
    | 'ReleaseRefusal'
    ? true
    : false
>
type FamilyCodes = Assert<FamilyCode extends 1 | 2 | 3 ? true : false>
type VerdictCodes = Assert<VerdictCode extends 1 | 2 | 3 | 4 | 5 ? true : false>
type ReasonNumbers = Assert<
  ReleaseRefusalReasonCode extends 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 ? true : false
>
type RefusalReasons = Assert<
  | 'BAD_SIGNATURE'
  | 'UNKNOWN_MANDATE'
  | 'BINDING_MISMATCH'
  | 'OPENING_MISMATCH'
  | 'FIELD_NOT_PERMITTED'
  | 'FIELD_SET_MISMATCH'
  | 'LIMIT_EXCEEDED'
  | 'FEE_MISMATCH'
  | 'RECIPIENT_MISMATCH'
  | 'TIMESTAMP_ORDER'
  | 'QUOTE_EXPIRED'
  | 'MANDATE_EXPIRED'
  | 'ORDER_RESERVED' extends ReleaseRefusalReason
    ? true
    : false
>

export type {
  ActionRecord,
  AllTenRecords,
  CheckedRecord,
  Countersign,
  CountersignedEnvelopeV2,
  DeliveryAck,
  FamilyCodes,
  Mandate,
  NoStringsCountersigned,
  NoStringsSettlement,
  OrderAcceptance,
  QuoteEnvelope,
  ReasonNumbers,
  RecordDomain,
  RefusalReasons,
  ReleaseApproval,
  ReleaseReceipt,
  ReleaseRefusal,
  ReleaseRequest,
  SettlementEnvelopeV2,
  SignatureWidth,
  TaskTimestamps,
  VerdictCodes,
}
export { buildActionRecord, buildMandate, buildReleaseRefusal }
