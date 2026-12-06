import { bytesToHex, getAddress, type Address, type Hex } from 'viem'
import {
  assertExactRecordKeys,
  assertSignedEnvelopeKeys,
  recordTypes,
  schemas,
    type RecordMessage,
  type RecordName,
  type SchemaName,
} from '../../.build/shared/v2/index.js'
import { parseIntegerJson } from '../json.js'
import { hash, parseManifest, type Manifest } from '../input.js'

export const v2RecordMap = {
  mandate: 'Mandate',
  alpha: 'QuoteEnvelope',
  beta: 'QuoteEnvelope',
  acceptance: 'OrderAcceptance',
  releaseRequest: 'ReleaseRequest',
  deliveryAck: 'DeliveryAck',
  releaseReceipt: 'ReleaseReceipt',
  actionRecord: 'ActionRecord',
  countersign: 'Countersign',
  releaseApproval: 'ReleaseApproval',
  releaseRefusal: 'ReleaseRefusal',
} as const satisfies Record<string, RecordName>

export type V2RecordKey = keyof typeof v2RecordMap
export const v2RecordKeys = Object.keys(v2RecordMap) as V2RecordKey[]

export type SignedV2<N extends RecordName> = {
  message: RecordMessage<N>
  signature: string
}

export interface DomainV2 {
  name: string
  version: string
  chainId: number
  verifyingContract: Address
}

export interface V2Records {
  mandate: SignedV2<'Mandate'>
  alpha?: SignedV2<'QuoteEnvelope'> | undefined
  beta?: SignedV2<'QuoteEnvelope'> | undefined
  acceptance?: SignedV2<'OrderAcceptance'> | undefined
  releaseRequest: SignedV2<'ReleaseRequest'>
  deliveryAck: SignedV2<'DeliveryAck'>
  deliveryAcks?: SignedV2<'DeliveryAck'>[] | undefined
  releaseReceipt: SignedV2<'ReleaseReceipt'>
  releaseReceipts?: SignedV2<'ReleaseReceipt'>[] | undefined
  actionRecord: SignedV2<'ActionRecord'>
  countersign?: SignedV2<'Countersign'> | undefined
  releaseApproval?: SignedV2<'ReleaseApproval'> | undefined
  releaseRefusal?: SignedV2<'ReleaseRefusal'> | undefined
}

export interface V2Openings {
  roleName: string
  mandate: { allowedNames: readonly string[]; mandatePolicySalt: Hex }
  alpha?: { requiredNames: readonly string[]; quoteFieldsSalt: Hex } | undefined
  beta?: { requiredNames: readonly string[]; quoteFieldsSalt: Hex } | undefined
  releaseRequest?: { requestedNames: readonly string[]; quoteFieldsSalt: Hex } | undefined
  result: { verdictCode: number; resultOutcomeSalt: Hex }
  registerEntry?: { name: string; role: string; status: string; asOfDate: bigint } | undefined
}

export interface BundleV2 {
  family: 'A' | 'B' | 'C'
  schema: SchemaName
  domain: DomainV2
  accounts: Record<string, Address>
  openings: V2Openings
  records: V2Records
  expectedDigests?: Record<string, Hex> | undefined
}

export interface ManifestV2 {
  chainId: number
  evidenceVault: Address
  institutionAuthority: Address
  releaseAuthority: Address
  agentRoles: Record<Address, readonly string[]>
  agentOfficers: Record<Address, Address>
}

export type ParsedManifestChoice =
  | { kind: 'v1'; manifest: Manifest }
  | { kind: 'v2'; manifest: ManifestV2 }

function objectWithKeys(
  value: unknown,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[],
  path: string,
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(path + ': expected object')
  const allowed = new Set([...requiredKeys, ...optionalKeys])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw Error(path + '.' + key + ': unknown key')
  }
  for (const key of requiredKeys) {
    if (!Object.hasOwn(value, key)) throw Error(path + '.' + key + ': missing key')
  }
  return value as Record<string, unknown>
}

function text(value: unknown, path: string): string {
  if (typeof value !== 'string') throw Error(path + ': expected string')
  return value
}

function address(value: unknown, path: string): Address {
  if (typeof value !== 'string' || !/^0x[\da-f]{40}$/i.test(value)) throw Error(path + ': expected address')
  return getAddress(value)
}

function uint(value: unknown, bits: number, path: string): bigint {
  if (typeof value === 'string') {
    throw Error(path + ': string in integer field')
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw Error(path + ': expected integer number')
    value = BigInt(value)
  }
  if (typeof value !== 'bigint') {
    throw Error(path + ': expected integer JSON value')
  }
  if (value < 0n || value >= 1n << BigInt(bits)) throw Error(path + ': integer out of range')
  return value
}

function smallUint(value: unknown, bits: 8 | 32 | 53, path: string): number {
  return Number(uint(value, bits, path))
}

function schemaFieldNames(schema: SchemaName, value: unknown, path: string): string[] {
  const allowed = new Set<string>(schemas[schema])
  if (!Array.isArray(value) || !value.every(name => typeof name === 'string' && allowed.has(name))) {
    throw Error(path + ': invalid field names')
  }
  return value
}

function parseSignedRecord<N extends RecordName>(primaryType: N, value: unknown, path: string): SignedV2<N> {
  const signed = objectWithKeys(value, ['message', 'signature'], [], path)
  assertSignedEnvelopeKeys(primaryType, signed)
  const fields = recordTypes[primaryType]
  const raw = signed.message as Record<string, unknown>
  assertExactRecordKeys(primaryType, raw)
  const rawFields = raw as unknown as Record<string, unknown>

  const parsedEntries = fields.map(({ name, type }) => {
    const fieldPath = `${path}.${name}`
    const v = rawFields[name]
    if (type === 'address') return [name, address(v, fieldPath)]
    if (type === 'bytes32') return [name, hash(v, fieldPath)]
    if (type === 'bool') {
      if (typeof v !== 'boolean') throw Error(fieldPath + ': expected boolean')
      return [name, v]
    }
    if (type === 'uint8') return [name, smallUint(v, 8, fieldPath)]
    if (type === 'uint32') return [name, smallUint(v, 32, fieldPath)]
    return [name, uint(v, type === 'uint64' ? 64 : 256, fieldPath)]
  })

  const signature =
    signed.signature instanceof Uint8Array ? bytesToHex(signed.signature) : text(signed.signature, `${path}.signature`)

  return {
    message: Object.fromEntries(parsedEntries) as RecordMessage<N>,
    signature,
  }
}

export function parseManifestV2(value: unknown): ManifestV2 {
  if (typeof value === 'string') value = parseIntegerJson(value)
  const m = objectWithKeys(
    value,
    ['chainId', 'evidenceVault', 'institutionAuthority', 'releaseAuthority', 'agentRoles', 'agentOfficers'],
    [],
    'manifestV2',
  )
  const rawRoles = objectWithKeys(m.agentRoles, [], Object.keys((m.agentRoles ?? {}) as object), 'manifestV2.agentRoles')
  const agentRoles: Record<Address, readonly string[]> = {}
  for (const [rawAgent, roles] of Object.entries(rawRoles)) {
    const agent = address(rawAgent, `manifestV2.agentRoles.${rawAgent}`)
    if (!Array.isArray(roles) || roles.length === 0 || !roles.every(r => typeof r === 'string' && r.length > 0)) {
      throw Error(`manifestV2.agentRoles.${rawAgent}: expected non-empty string[]`)
    }
    agentRoles[agent] = roles
  }

  const rawOfficers = objectWithKeys(
    m.agentOfficers,
    [],
    Object.keys((m.agentOfficers ?? {}) as object),
    'manifestV2.agentOfficers',
  )
  const agentOfficers: Record<Address, Address> = {}
  for (const [rawAgent, rawOfficer] of Object.entries(rawOfficers)) {
    const agent = address(rawAgent, `manifestV2.agentOfficers.${rawAgent}`)
    agentOfficers[agent] = address(rawOfficer, `manifestV2.agentOfficers.${rawAgent}`)
  }

  return {
    chainId: smallUint(m.chainId, 53, 'manifestV2.chainId'),
    evidenceVault: address(m.evidenceVault, 'manifestV2.evidenceVault'),
    institutionAuthority: address(m.institutionAuthority, 'manifestV2.institutionAuthority'),
    releaseAuthority: address(m.releaseAuthority, 'manifestV2.releaseAuthority'),
    agentRoles,
    agentOfficers,
  }
}

export function parseManifestChoice(value: unknown): ParsedManifestChoice {
  const parsed = typeof value === 'string' ? parseIntegerJson(value) : value
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Error('manifest: expected object')
  }
  if (Object.hasOwn(parsed, 'evidenceVault') || Object.hasOwn(parsed, 'institutionAuthority')) {
    return { kind: 'v2', manifest: parseManifestV2(parsed) }
  }
  return { kind: 'v1', manifest: parseManifest(parsed) }
}

function parseQuoteOpening(schema: SchemaName, value: unknown, path: string) {
  const o = objectWithKeys(value, ['requiredNames', 'quoteFieldsSalt'], [], path)
  return {
    requiredNames: schemaFieldNames(schema, o.requiredNames, `${path}.requiredNames`),
    quoteFieldsSalt: hash(o.quoteFieldsSalt, `${path}.quoteFieldsSalt`),
  }
}

export function parseBundleV2(value: unknown): BundleV2 {
  if (typeof value === 'string') value = parseIntegerJson(value)
  const b = objectWithKeys(
    value,
    ['family', 'schema', 'domain', 'accounts', 'openings', 'records'],
    ['expectedDigests'],
    'bundleV2',
  )

  const family = text(b.family, 'bundleV2.family')
  if (family !== 'A' && family !== 'B' && family !== 'C') throw Error('bundleV2.family: expected A, B or C')

  const schema = text(b.schema, 'bundleV2.schema')
  if (schema !== 'invoice' && schema !== 'withdrawal' && schema !== 'transaction') {
    throw Error('bundleV2.schema: unknown schema')
  }
  const expectedSchemaByFamily = { A: 'invoice', B: 'withdrawal', C: 'transaction' } as const
  if (schema !== expectedSchemaByFamily[family]) {
    throw Error(`bundleV2.schema: expected ${expectedSchemaByFamily[family]} for family ${family}, got ${schema}`)
  }

  const d = objectWithKeys(b.domain, ['name', 'version', 'chainId', 'verifyingContract'], [], 'bundleV2.domain')
  const domain: DomainV2 = {
    name: text(d.name, 'bundleV2.domain.name'),
    version: text(d.version, 'bundleV2.domain.version'),
    chainId: smallUint(d.chainId, 53, 'bundleV2.domain.chainId'),
    verifyingContract: address(d.verifyingContract, 'bundleV2.domain.verifyingContract'),
  }

  const rawAccounts = objectWithKeys(b.accounts, [], Object.keys((b.accounts ?? {}) as object), 'bundleV2.accounts')
  const accounts: Record<string, Address> = {}
  for (const [k, addr] of Object.entries(rawAccounts)) {
    accounts[k] = address(addr, `bundleV2.accounts.${k}`)
  }

  const o = objectWithKeys(
    b.openings,
    ['roleName', 'mandate', 'result'],
    ['alpha', 'beta', 'releaseRequest', 'registerEntry'],
    'bundleV2.openings',
  )
  const om = objectWithKeys(o.mandate, ['allowedNames', 'mandatePolicySalt'], [], 'openings.mandate')
  const ores = objectWithKeys(o.result, ['verdictCode', 'resultOutcomeSalt'], [], 'openings.result')

  const openings: V2Openings = {
    roleName: text(o.roleName, 'openings.roleName'),
    mandate: {
      allowedNames: schemaFieldNames(schema, om.allowedNames, 'openings.mandate.allowedNames'),
      mandatePolicySalt: hash(om.mandatePolicySalt, 'openings.mandate.mandatePolicySalt'),
    },
    result: {
      verdictCode: smallUint(ores.verdictCode, 8, 'openings.result.verdictCode'),
      resultOutcomeSalt: hash(ores.resultOutcomeSalt, 'openings.result.resultOutcomeSalt'),
    },
  }
  if (o.alpha !== undefined) openings.alpha = parseQuoteOpening(schema, o.alpha, 'openings.alpha')
  if (o.beta !== undefined) openings.beta = parseQuoteOpening(schema, o.beta, 'openings.beta')
  if (o.releaseRequest !== undefined) {
    const orr = objectWithKeys(o.releaseRequest, ['requestedNames', 'quoteFieldsSalt'], [], 'openings.releaseRequest')
    openings.releaseRequest = {
      requestedNames: schemaFieldNames(schema, orr.requestedNames, 'openings.releaseRequest.requestedNames'),
      quoteFieldsSalt: hash(orr.quoteFieldsSalt, 'openings.releaseRequest.quoteFieldsSalt'),
    }
  }
  if (o.registerEntry !== undefined) {
    const ore = objectWithKeys(o.registerEntry, ['name', 'role', 'status', 'asOfDate'], [], 'openings.registerEntry')
    const asOfRaw = Number.isSafeInteger(ore.asOfDate) ? BigInt(ore.asOfDate as number) : ore.asOfDate
    openings.registerEntry = {
      name: text(ore.name, 'openings.registerEntry.name'),
      role: text(ore.role, 'openings.registerEntry.role'),
      status: text(ore.status, 'openings.registerEntry.status'),
      asOfDate: uint(asOfRaw, 64, 'openings.registerEntry.asOfDate'),
    }
  }

  const r = objectWithKeys(
    b.records,
    ['mandate', 'releaseRequest', 'deliveryAck', 'releaseReceipt', 'actionRecord'],
    ['alpha', 'beta', 'acceptance', 'countersign', 'releaseApproval', 'releaseRefusal', 'releaseReceipts', 'deliveryAcks'],
    'bundleV2.records',
  )
  const records: V2Records = {
    mandate: parseSignedRecord('Mandate', r.mandate, 'records.mandate'),
    releaseRequest: parseSignedRecord('ReleaseRequest', r.releaseRequest, 'records.releaseRequest'),
    deliveryAck: parseSignedRecord('DeliveryAck', r.deliveryAck, 'records.deliveryAck'),
    releaseReceipt: parseSignedRecord('ReleaseReceipt', r.releaseReceipt, 'records.releaseReceipt'),
    actionRecord: parseSignedRecord('ActionRecord', r.actionRecord, 'records.actionRecord'),
  }
  if (r.alpha !== undefined) records.alpha = parseSignedRecord('QuoteEnvelope', r.alpha, 'records.alpha')
  if (r.beta !== undefined) records.beta = parseSignedRecord('QuoteEnvelope', r.beta, 'records.beta')
  if (r.acceptance !== undefined) {
    records.acceptance = parseSignedRecord('OrderAcceptance', r.acceptance, 'records.acceptance')
  }
  if (r.countersign !== undefined) records.countersign = parseSignedRecord('Countersign', r.countersign, 'records.countersign')
  if (r.releaseApproval !== undefined) {
    records.releaseApproval = parseSignedRecord('ReleaseApproval', r.releaseApproval, 'records.releaseApproval')
  }
  if (r.releaseRefusal !== undefined) {
    records.releaseRefusal = parseSignedRecord('ReleaseRefusal', r.releaseRefusal, 'records.releaseRefusal')
  }
  if (r.deliveryAcks !== undefined) {
    if (!Array.isArray(r.deliveryAcks) || r.deliveryAcks.length === 0) {
      throw Error('records.deliveryAcks: expected non-empty array')
    }
    records.deliveryAcks = r.deliveryAcks.map((item, i) =>
      parseSignedRecord('DeliveryAck', item, `records.deliveryAcks[${i}]`),
    )
  }
  if (r.releaseReceipts !== undefined) {
    if (!Array.isArray(r.releaseReceipts) || r.releaseReceipts.length === 0) {
      throw Error('records.releaseReceipts: expected non-empty array')
    }
    records.releaseReceipts = r.releaseReceipts.map((item, i) =>
      parseSignedRecord('ReleaseReceipt', item, `records.releaseReceipts[${i}]`),
    )
  }

  let expectedDigests: Record<string, Hex> | undefined
  if (b.expectedDigests !== undefined) {
    const ed = objectWithKeys(
      b.expectedDigests,
      [],
      Object.keys((b.expectedDigests ?? {}) as object),
      'bundleV2.expectedDigests',
    )
    expectedDigests = Object.fromEntries(
      Object.entries(ed).map(([k, v]) => [k, hash(v, `bundleV2.expectedDigests.${k}`)]),
    )
  }

  return { family, schema, domain, accounts, openings, records, expectedDigests }
}
