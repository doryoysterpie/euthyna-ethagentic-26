import { keccak256, stringToHex } from 'viem'

export const invoiceFields = [
  'customer_name',
  'customer_account_no',
  'po_number',
  'invoice_amount',
  'line_items',
  'internal_risk_note',
  'vendor_name',
  'vendor_id',
  'payee_account_ref',
] as const

export const withdrawalFields = [
  'account_id',
  'holder_name',
  'holder_kyc_tier',
  'balance',
  'withdrawal_amount',
  'destination_ref',
  'internal_risk_note',
] as const

export const transactionFields = [
  'txn_id',
  'txn_amount',
  'payer_name',
  'counterparty_ref',
  'flag_reason',
  'internal_risk_note',
] as const

export const schemas = {
  invoice: invoiceFields,
  withdrawal: withdrawalFields,
  transaction: transactionFields,
} as const

export const DECIMAL_AMOUNT_PATTERN = /^(0|[1-9]\d*)\.\d{2}$/

export const decimalAmountFields = {
  invoice: new Set<string>(['invoice_amount']),
  withdrawal: new Set<string>(['balance', 'withdrawal_amount']),
  transaction: new Set<string>(['txn_amount']),
} as const

export function assertCanonicalDecimalString(value: string, field = 'amount'): string {
  unicodeString(value)
  if (!DECIMAL_AMOUNT_PATTERN.test(value)) {
    throw new TypeError(`Invalid canonical decimal string for ${field}`)
  }
  return value
}

export type SchemaName = keyof typeof schemas
export type InvoiceFieldName = (typeof invoiceFields)[number]
export type WithdrawalFieldName = (typeof withdrawalFields)[number]
export type TransactionFieldName = (typeof transactionFields)[number]
export type FieldName<S extends SchemaName = SchemaName> = (typeof schemas)[S][number]

export type Json = null | boolean | number | string | readonly Json[] | JsonObject
export type JsonObject = { readonly [key: string]: Json }

export type InvoiceRecord = Record<Exclude<InvoiceFieldName, 'line_items'>, string> & {
  line_items: readonly JsonObject[]
}
export type WithdrawalRecord = Record<WithdrawalFieldName, string>
export type TransactionRecord = Record<TransactionFieldName, string>

export type SchemaRecordMap = {
  invoice: InvoiceRecord
  withdrawal: WithdrawalRecord
  transaction: TransactionRecord
}
export type SchemaRecord<S extends SchemaName> = SchemaRecordMap[S]

export function hashText(text: string) {
  return keccak256(stringToHex(text))
}

export const TAG_VAL = hashText('SV_VAL_V1')
export const TAG_RECORD = hashText('SV_RECORD_V1')
export const TAG_FIELDS = hashText('SV_FIELDS_V1')
export const TAG_OUTCOME = hashText('SV_OUTCOME_V1')
export const TAG_QUOTES = hashText('SV_QUOTES_V1')
export const TAG_DELIVERY = hashText('SV_DELIVERY_V1')
export const TAG_EVIDENCE = hashText('SV_EVIDENCE_V1')

function unicodeString(value: string): string {
  if (!value.isWellFormed()) throw new TypeError('Unpaired surrogate')
  return value
}

export function canonicalJson(value: Json): string {
  if (typeof value === 'string') return JSON.stringify(unicodeString(value))
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite number')
    return JSON.stringify(value)
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const object = value as JsonObject
  return (
    '{' +
    Object.keys(object)
      .sort()
      .map(key => {
        const entry = object[key]
        if (entry === undefined) throw new TypeError('Undefined JSON value')
        return JSON.stringify(unicodeString(key)) + ':' + canonicalJson(entry)
      })
      .join(',') +
    '}'
  )
}

export function canonicalValue<S extends SchemaName>(
  schema: S,
  record: SchemaRecord<S>,
  field: FieldName<S>,
): string {
  if (schema === 'invoice' && field === 'line_items') {
    return canonicalJson((record as InvoiceRecord).line_items)
  }
  const value = (record as Record<string, unknown>)[field]
  if (typeof value !== 'string') throw new TypeError(`Expected string value for field ${field}`)
  if (decimalAmountFields[schema].has(field)) {
    return assertCanonicalDecimalString(value, field)
  }
  return unicodeString(value)
}

export function canonicalSortedUniqueJson(names: readonly string[]): string {
  const sorted = [...new Set(names.map(unicodeString))].sort((a, b) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  )
  return JSON.stringify(sorted)
}
