import { bytesToHex, getAddress, isAddress, type Address, type Hex } from 'viem'
import { invoiceFields, recordTypes, type AuditBundle, type FieldName, type RecordDomain, type RecordMessage } from '../.build/shared/index.js'
import { parseIntegerJson } from './json.js'

export const types = {
  mandate: 'Mandate', alpha: 'QuoteEnvelope', beta: 'QuoteEnvelope', acceptance: 'OrderAcceptance',
  releaseRequest: 'ReleaseRequest', deliveryAck: 'DeliveryAck', releaseReceipt: 'ReleaseReceipt', result: 'VerificationResult',
} as const
export type RecordKey = keyof typeof types
export const recordKeys = Object.keys(types) as RecordKey[]
export const providers = ['alpha', 'beta'] as const
export type Provider = typeof providers[number]
type Message<K extends RecordKey> = RecordMessage<typeof types[K]>
type Records = { [K in RecordKey]: { message: Message<K>, signature: string } }
export interface Bundle {
  domain: RecordDomain
  records: Records
  openings: Omit<AuditBundle['openings'], 'result'> & { result: { verdictCode: number, resultOutcomeSalt: Hex } }
  decisionRationale: string
}
export interface Manifest {
  chainId: number
  settlementVault: Address
  mockUSDC: Address
  paymentTokenDecimals: number
  bankAuthority: Address
  releaseAuthority: Address
  buyerAgent: Address
  providers: Record<Provider, { signer: Address, payoutRecipient: Address }>
}

function object(value: unknown, keys: readonly string[], path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(path + ': expected object')
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw Error(path + '.' + key + ': unknown key')
  for (const key of keys) if (!Object.hasOwn(value, key)) throw Error(path + '.' + key + ': missing key')
  return value as Record<string, unknown>
}
function text(value: unknown, path: string): string {
  if (typeof value !== 'string') throw Error(path + ': expected string')
  return value
}
export function hash(value: unknown, path: string): Hex {
  if (typeof value !== 'string' || !/^0x[\da-f]{64}$/i.test(value)) throw Error(path + ': expected bytes32')
  return value.toLowerCase() as Hex
}
// 0x and 40 hex digits, in one case or with a valid EIP-55 checksum, and never the zero address.
function address(value: unknown, path: string): Address {
  const message = path + ': expected address'
  if (typeof value !== 'string' || !/^0x[\da-fA-F]{40}$/.test(value)) throw Error(message)
  const digits = value.slice(2)
  const singleCase = digits === digits.toLowerCase() || digits === digits.toUpperCase()
  if (!singleCase && !isAddress(value, { strict: true })) throw Error(message)
  if (/^0+$/.test(digits)) throw Error(message)
  return getAddress(`0x${digits.toLowerCase()}`)
}
function uint(value: unknown, bits: number, path: string): bigint {
  if (typeof value !== 'bigint' && !(typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)))
    throw Error(path + ': expected bigint or decimal string, or pass the original JSON text')
  const n = BigInt(value)
  if (n < 0n || n >= 1n << BigInt(bits)) throw Error(path + ': integer out of range')
  return n
}
function smallUint(value: unknown, bits: 8 | 53, path: string): number {
  if (Number.isSafeInteger(value)) value = BigInt(value as number)
  return Number(uint(value, bits, path))
}
function names(value: unknown, path: string): FieldName[] {
  if (!Array.isArray(value) || !value.every(name => invoiceFields.includes(name))) throw Error(path + ': invalid field names')
  return value
}
function provider(value: unknown, path: string) {
  const p = object(value, ['signer','payoutRecipient'], path)
  return { signer: address(p.signer, path + '.signer'), payoutRecipient: address(p.payoutRecipient, path + '.payoutRecipient') }
}
export function parseManifest(value: unknown): Manifest {
  if (typeof value === 'string') value = parseIntegerJson(value)
  const m = object(value, ['chainId','settlementVault','mockUSDC','paymentTokenDecimals','bankAuthority','releaseAuthority','buyerAgent','providers'], 'manifest')
  const p = object(m.providers, providers, 'manifest.providers')
  return {
    chainId: smallUint(m.chainId, 53, 'chainId'), settlementVault: address(m.settlementVault, 'settlementVault'),
    mockUSDC: address(m.mockUSDC, 'mockUSDC'), paymentTokenDecimals: smallUint(m.paymentTokenDecimals, 8, 'paymentTokenDecimals'),
    bankAuthority: address(m.bankAuthority, 'bankAuthority'), releaseAuthority: address(m.releaseAuthority, 'releaseAuthority'),
    buyerAgent: address(m.buyerAgent, 'buyerAgent'), providers: { alpha: provider(p.alpha, 'providers.alpha'), beta: provider(p.beta, 'providers.beta') },
  }
}
function parseRecord<K extends RecordKey>(key: K, value: unknown) {
  const signed = object(value, ['message','signature'], key)
  const fields = recordTypes[types[key]]
  const raw = object(signed.message, fields.map(f => f.name), key + '.message')
  const entries = fields.map(({ name, type }) => {
    const path = key + '.' + name, v = raw[name]
    if (type === 'address') return [name, address(v, path)]
    if (type === 'bytes32') return [name, hash(v, path)]
    if (type === 'bool') {
      if (typeof v !== 'boolean') throw Error(path + ': expected boolean')
      return [name, v]
    }
    if (type === 'uint8') return [name, smallUint(v, 8, path)]
    return [name, uint(v, type === 'uint64' ? 64 : 256, path)]
  })
  return { message: Object.fromEntries(entries) as Message<K>, signature: signed.signature instanceof Uint8Array ? bytesToHex(signed.signature) : text(signed.signature, key + '.signature') }
}
function quoteOpening(value: unknown, path: string) {
  const o = object(value, ['requiredNames','quoteFieldsSalt'], path)
  return { requiredNames: names(o.requiredNames, path), quoteFieldsSalt: hash(o.quoteFieldsSalt, path) }
}
export function parseBundle(value: unknown): Bundle {
  if (typeof value === 'string') value = parseIntegerJson(value)
  const b = object(value, ['domain','records','openings','decisionRationale'], 'bundle')
  const d = object(b.domain, ['name','version','chainId','verifyingContract'], 'domain')
  if (d.name !== 'SettlementVault' || d.version !== '1') throw Error('domain: invalid name or version')
  const r = object(b.records, recordKeys, 'records')
  const o = object(b.openings, ['mandate','alpha','beta','result'], 'openings')
  const m = object(o.mandate, ['allowedNames','mandatePolicySalt'], 'openings.mandate')
  const res = object(o.result, ['verdictCode','resultOutcomeSalt'], 'openings.result')
  return {
    records: Object.fromEntries(recordKeys.map(k => [k, parseRecord(k, r[k])])) as Records,
    domain: { name: d.name, version: d.version, chainId: smallUint(d.chainId, 53, 'domain.chainId'), verifyingContract: address(d.verifyingContract, 'domain.verifyingContract') },
    openings: {
      mandate: { allowedNames: names(m.allowedNames, 'allowedNames'), mandatePolicySalt: hash(m.mandatePolicySalt, 'mandatePolicySalt') },
      alpha: quoteOpening(o.alpha,'openings.alpha'), beta: quoteOpening(o.beta,'openings.beta'),
      result: { verdictCode: smallUint(res.verdictCode, 8, 'verdictCode'), resultOutcomeSalt: hash(res.resultOutcomeSalt, 'resultOutcomeSalt') },
    },
    decisionRationale: text(b.decisionRationale, 'decisionRationale'),
  }
}
