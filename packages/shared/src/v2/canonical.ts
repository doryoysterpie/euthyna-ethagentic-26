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

export const lineItemNonMoneyKeys = ['description', 'item', 'quantity'] as const

export const lineItemMoneyKeys = [
  'unit_price',
  'amount',
  'price',
  'total',
  'line_total',
  'subtotal',
  'tax',
  'tax_amount',
  'fee',
  'discount',
] as const

export const lineItemKeys = [...lineItemNonMoneyKeys, ...lineItemMoneyKeys] as const

const lineItemMoneyKeySet = new Set<string>(lineItemMoneyKeys)
const lineItemAllowedKeySet = new Set<string>(lineItemKeys)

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

function hashUtf8(text: string) {
  return keccak256(stringToHex(text))
}

export const TAG_VAL = hashUtf8('SV_VAL_V1')
export const TAG_RECORD = hashUtf8('SV_RECORD_V1')
export const TAG_FIELDS = hashUtf8('SV_FIELDS_V1')
export const TAG_OUTCOME = hashUtf8('SV_OUTCOME_V1')
export const TAG_QUOTES = hashUtf8('SV_QUOTES_V1')
export const TAG_DELIVERY = hashUtf8('SV_DELIVERY_V1')
export const TAG_EVIDENCE = hashUtf8('SV_EVIDENCE_V1')

function unicodeString(value: string): string {
  if (!value.isWellFormed()) throw new TypeError('Unpaired surrogate')
  return value
}

function isPlainObject(value: object): value is JsonObject {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function validateLineItems(value: Json): void {
  if (!Array.isArray(value)) throw new TypeError('Expected line_items array')
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) throw new TypeError('Sparse array')
    const item = value[i]
    if (item === null || typeof item !== 'object' || Array.isArray(item) || !isPlainObject(item)) {
      throw new TypeError('Expected line_items element to be a plain object')
    }
    const object = item as JsonObject
    for (const key of Object.keys(object)) {
      const entry = object[key]
      if (entry === undefined) throw new TypeError('Undefined JSON value')
      if (!lineItemAllowedKeySet.has(key)) {
        throw new TypeError(`Unsupported line_items key: ${key}`)
      }
      if (lineItemMoneyKeySet.has(key)) {
        if (typeof entry !== 'string') {
          throw new TypeError(`Expected canonical decimal string for money key ${key}`)
        }
        assertCanonicalDecimalString(entry, key)
      } else if (key === 'quantity') {
        if (typeof entry !== 'number' || !Number.isFinite(entry)) {
          throw new TypeError('Expected finite number for line_items quantity')
        }
      } else {
        if (typeof entry !== 'string') {
          throw new TypeError(`Expected string for line_items key ${key}`)
        }
        unicodeString(entry)
      }
    }
  }
}

export function canonicalJson(value: Json): string {
  if (typeof value === 'string') return JSON.stringify(unicodeString(value))
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite number')
    return JSON.stringify(value)
  }
  if (typeof value === 'boolean' || value === null) return JSON.stringify(value)
  if (typeof value !== 'object') throw new TypeError('Unsupported JSON value')
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) throw new TypeError('Sparse array')
      parts.push(canonicalJson(value[i] as Json))
    }
    return '[' + parts.join(',') + ']'
  }
  if (!isPlainObject(value)) throw new TypeError('Non-plain JSON object')
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map(key => {
        const entry = value[key]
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
    const items = (record as InvoiceRecord).line_items
    if (!Array.isArray(items)) throw new TypeError('Expected array for line_items')
    validateLineItems(items)
    return canonicalJson(items)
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
