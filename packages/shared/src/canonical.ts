import { keccak256, stringToHex } from 'viem'

export const invoiceFields = [
  'customer_name', 'customer_account_no', 'po_number', 'invoice_amount',
  'line_items', 'internal_risk_note', 'vendor_name', 'vendor_id', 'payee_account_ref',
] as const

export type FieldName = typeof invoiceFields[number]
export type Json = null | boolean | number | string | readonly Json[] | JsonObject
export type JsonObject = { readonly [key: string]: Json }
export type Invoice = Record<Exclude<FieldName, 'line_items'>, string> & {
  line_items: readonly JsonObject[]
}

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

function canonicalJson(value: Json): string {
  if (typeof value === 'string') return JSON.stringify(unicodeString(value))
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Non-finite number')
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const object = value as JsonObject
  return '{' + Object.keys(object).sort().map(key =>
    JSON.stringify(unicodeString(key)) + ':' + canonicalJson(object[key])
  ).join(',') + '}'
}

export function canonicalValue(invoice: Invoice, field: FieldName): string {
  return field === 'line_items' ? canonicalJson(invoice.line_items) : unicodeString(invoice[field])
}

export function canonicalSortedUniqueJson(names: readonly string[]): string {
  const sorted = [...new Set(names.map(unicodeString))]
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  return JSON.stringify(sorted)
}
