import type {
  ActionRecord,
  Countersign,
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
  TaskTimestamps,
  VerdictCode,
} from '../../src/v2/index.js'
import { hashRecord } from '@euthyna/shared/v2'

type Assert<T extends true> = T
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
  Countersign,
  DeliveryAck,
  FamilyCodes,
  Mandate,
  OrderAcceptance,
  QuoteEnvelope,
  ReasonNumbers,
  RecordDomain,
  RefusalReasons,
  ReleaseApproval,
  ReleaseReceipt,
  ReleaseRefusal,
  ReleaseRequest,
  TaskTimestamps,
  VerdictCodes,
}
export { hashRecord }
