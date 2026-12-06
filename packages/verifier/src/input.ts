import { bytesToHex, type Address, type Hex } from 'viem'
import { invoiceFields, recordTypes, strictAddress, withinUint, type AuditBundle, type BoundedUint, type FieldName, type RecordDomain, type RecordMessage } from '../.build/shared/index.js'
import { parseBundleJson, parseIntegerJson } from './json.js'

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
  // The name of an unknown key comes from the input, so the message names only the object holding it.
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw Error(path + ': unknown key')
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
// Every address the verifier reads, in the manifest and in the bundle (the domain's verifying contract
// and each record's address fields), is read by the one strict reader the services also use
// (packages/shared/src/address.ts): single case or a valid EIP-55 checksum, and never zero. The
// message names the path only.
function address(value: unknown, path: string): Address {
  return strictAddress(value, path + ': expected address')
}
function integer(value: unknown, path: string): bigint {
  if (typeof value !== 'bigint' && !(typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)))
    throw Error(path + ': expected bigint or decimal string, or pass the original JSON text')
  return BigInt(value)
}
// A signed record's integer field, bounded by the shared table (packages/shared/src/bounds.ts) the
// services' record parser also reads: a uint64 is a time, 0..2^63 - 1.
function uint(value: unknown, type: BoundedUint, path: string): bigint {
  const n = integer(value, path)
  if (!withinUint(type, n)) throw Error(path + ': integer out of range')
  return n
}
/** A uint8, or a chain ID (0 to 2^53 - 1), as a number. The services' deploy outputs call this for the chain ID. */
export function smallUint(value: unknown, type: 'uint8' | 'chainId', path: string): number {
  if (Number.isSafeInteger(value)) value = BigInt(value as number)
  if (type === 'uint8') return Number(uint(value, 'uint8', path))
  const n = integer(value, path)
  if (n < 0n || n >= 1n << 53n) throw Error(path + ': integer out of range')
  return Number(n)
}
// The bundle's number rule, by width. In JSON text a uint64 or uint256 is a canonical decimal string,
// since JSON numbers lose precision above 2^53, and a uint8 is a JSON number; each refuses the other
// form. An object built in memory is not JSON: its wide integers may be bigints.
function wideUint(value: unknown, type: 'uint64' | 'uint256', path: string, fromJson: boolean): bigint {
  if (fromJson && (typeof value === 'bigint' || typeof value === 'number'))
    throw Error(path + ': expected decimal string, not a JSON number')
  return uint(value, type, path)
}
function count(value: unknown, path: string): number {
  if (typeof value === 'string') throw Error(path + ': expected number, not text')
  if (typeof value !== 'bigint' && !Number.isSafeInteger(value)) throw Error(path + ': expected integer number')
  return smallUint(value, 'uint8', path)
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
    chainId: smallUint(m.chainId, 'chainId', 'chainId'), settlementVault: address(m.settlementVault, 'settlementVault'),
    mockUSDC: address(m.mockUSDC, 'mockUSDC'), paymentTokenDecimals: smallUint(m.paymentTokenDecimals, 'uint8', 'paymentTokenDecimals'),
    bankAuthority: address(m.bankAuthority, 'bankAuthority'), releaseAuthority: address(m.releaseAuthority, 'releaseAuthority'),
    buyerAgent: address(m.buyerAgent, 'buyerAgent'), providers: { alpha: provider(p.alpha, 'providers.alpha'), beta: provider(p.beta, 'providers.beta') },
  }
}
function parseRecord<K extends RecordKey>(key: K, value: unknown, fromJson: boolean) {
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
    if (type === 'uint8') return [name, count(v, path)]
    return [name, wideUint(v, type === 'uint64' ? 'uint64' : 'uint256', path, fromJson)]
  })
  return { message: Object.fromEntries(entries) as Message<K>, signature: signed.signature instanceof Uint8Array ? bytesToHex(signed.signature) : text(signed.signature, key + '.signature') }
}
function quoteOpening(value: unknown, path: string) {
  const o = object(value, ['requiredNames','quoteFieldsSalt'], path)
  return { requiredNames: names(o.requiredNames, path), quoteFieldsSalt: hash(o.quoteFieldsSalt, path) }
}
export function parseBundle(value: unknown): Bundle {
  const fromJson = typeof value === 'string'
  if (typeof value === 'string') value = parseBundleJson(value)
  const b = object(value, ['domain','records','openings','decisionRationale'], 'bundle')
  const d = object(b.domain, ['name','version','chainId','verifyingContract'], 'domain')
  if (d.name !== 'SettlementVault' || d.version !== '1') throw Error('domain: invalid name or version')
  const r = object(b.records, recordKeys, 'records')
  const o = object(b.openings, ['mandate','alpha','beta','result'], 'openings')
  const m = object(o.mandate, ['allowedNames','mandatePolicySalt'], 'openings.mandate')
  const res = object(o.result, ['verdictCode','resultOutcomeSalt'], 'openings.result')
  return {
    records: Object.fromEntries(recordKeys.map(k => [k, parseRecord(k, r[k], fromJson)])) as Records,
    domain: { name: d.name, version: d.version, chainId: smallUint(d.chainId, 'chainId', 'domain.chainId'), verifyingContract: address(d.verifyingContract, 'domain.verifyingContract') },
    openings: {
      mandate: { allowedNames: names(m.allowedNames, 'allowedNames'), mandatePolicySalt: hash(m.mandatePolicySalt, 'mandatePolicySalt') },
      alpha: quoteOpening(o.alpha,'openings.alpha'), beta: quoteOpening(o.beta,'openings.beta'),
      result: { verdictCode: count(res.verdictCode, 'verdictCode'), resultOutcomeSalt: hash(res.resultOutcomeSalt, 'resultOutcomeSalt') },
    },
    decisionRationale: text(b.decisionRationale, 'decisionRationale'),
  }
}
