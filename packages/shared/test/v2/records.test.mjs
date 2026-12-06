import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { recoverAddress, zeroAddress, zeroHash } from 'viem'
import { mnemonicToAccount } from 'viem/accounts'
import * as v2Entry from '@euthyna/shared/v2'
import {
  DRAFT_WRITTEN,
  FAMILY_PURCHASING,
  FAMILY_REPORTING,
  FAMILY_SCREENING,
  FIXTURE_DOMAIN,
  HOLD_WITHDRAWAL,
  MATCH,
  MISMATCH,
  RELEASE_REFUSAL_REASON_CODES,
  RELEASE_WITHDRAWAL,
  TAG_DELIVERY,
  TAG_EVIDENCE,
  TAG_FIELDS,
  TAG_OUTCOME,
  TAG_QUOTES,
  TAG_RECORD,
  TAG_VAL,
  assertActionFeeAndRecipientForFamily,
  assertArtifactHashForFamily,
  assertCanonicalDecimalString,
  assertExactRecordKeys,
  assertMandateFeeForFamily,
  assertSignedEnvelopeKeys,
  assertValidFamily,
  assertValidRefusalReasonCode,
  assertValidVerdictCode,
  buildActionRecord,
  buildCountersign,
  buildDeliveryAck,
  buildMandate,
  buildOrderAcceptance,
  buildQuoteEnvelope,
  buildReleaseApproval,
  buildReleaseReceipt,
  buildReleaseRefusal,
  buildReleaseRequest,
  canonicalJson,
  canonicalSortedUniqueJson,
  canonicalValue,
  commitFieldSet,
  consideredQuotesRoot,
  deliveryId,
  draftArtifactHash,
  evidenceBundleHash,
  fieldLeaf,
  humanRoleHash,
  invoiceFields,
  isValidFamily,
  isValidRefusalReasonCode,
  isValidVerdictCode,
  lineItemMoneyKeys,
  outcomeCommit,
  recordCommitment,
  recordCommitmentFromLeaves,
  recordTypes,
  registerEntryHash,
  transactionFields,
  validateTimestamps,
  withdrawalFields,
} from '../../src/v2/index.ts'

const readJson = relPath => JSON.parse(readFileSync(new URL(relPath, import.meta.url), 'utf8'))
const order1Bundle = readJson('../../fixtures/v2/order-1.bundle.json')
const order1Inputs = readJson('../../fixtures/v2/order-1.test-inputs.json')
const screen1Bundle = readJson('../../fixtures/v2/screen-1.bundle.json')
const screen1Inputs = readJson('../../fixtures/v2/screen-1.test-inputs.json')
const report1Bundle = readJson('../../fixtures/v2/report-1.bundle.json')
const report1Inputs = readJson('../../fixtures/v2/report-1.test-inputs.json')
const agreement = readJson('./digest-agreement.json')

const MNEMONIC = 'test test test test test test test test test test test junk'
const anvilAccounts = Array.from({ length: 8 }, (_, addressIndex) => mnemonicToAccount(MNEMONIC, { addressIndex }).address)

function typedMessage(type, message) {
  const typed = { ...message }
  for (const field of recordTypes[type]) {
    if (['uint64', 'uint256'].includes(field.type)) typed[field.name] = BigInt(message[field.name])
  }
  return typed
}

const builders = {
  Mandate: (domain, message) => buildMandate(domain, message),
  QuoteEnvelope: (domain, message) => buildQuoteEnvelope(domain, message),
  OrderAcceptance: (domain, message) => buildOrderAcceptance(domain, message),
  ReleaseRequest: (domain, message) => buildReleaseRequest(domain, message),
  DeliveryAck: (domain, message) => buildDeliveryAck(domain, message),
  ReleaseReceipt: (domain, message) => buildReleaseReceipt(domain, message),
  Countersign: (domain, message) => buildCountersign(domain, message),
  ReleaseApproval: (domain, message) => buildReleaseApproval(domain, message),
  ReleaseRefusal: (domain, message) => buildReleaseRefusal(domain, message),
}

function buildRecord(domain, type, message, mandate) {
  if (type === 'ActionRecord') return buildActionRecord(domain, mandate, message)
  return builders[type](domain, message)
}

function collectLeafValues(value, out = []) {
  if (value === null || typeof value !== 'object') {
    out.push(value)
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectLeafValues(item, out)
    return out
  }
  for (const entry of Object.values(value)) collectLeafValues(entry, out)
  return out
}

test('exports only checked builders (no raw hash functions) and omits TAG_ACTION', () => {
  expect(Object.hasOwn(v2Entry, 'hashRecord')).toBe(false)
  expect(Object.hasOwn(v2Entry, 'hashText')).toBe(false)
  expect(Object.hasOwn(v2Entry, 'TAG_ACTION')).toBe(false)
  const solSource = readFileSync(new URL('../../../../contracts/src/v2/EvidenceVaultRecords.sol', import.meta.url), 'utf8')
  expect(solSource).not.toMatch(/\bTAG_ACTION\b/)
  expect(solSource).not.toMatch(/function (?:structHash|digest)\b/)

  expect([TAG_VAL, TAG_RECORD, TAG_FIELDS, TAG_OUTCOME, TAG_QUOTES, TAG_DELIVERY, TAG_EVIDENCE]).toHaveLength(7)
  expect(Object.keys(recordTypes)).toEqual([
    'Mandate',
    'QuoteEnvelope',
    'OrderAcceptance',
    'ReleaseRequest',
    'DeliveryAck',
    'ReleaseReceipt',
    'ActionRecord',
    'Countersign',
    'ReleaseApproval',
    'ReleaseRefusal',
  ])
  expect(RELEASE_REFUSAL_REASON_CODES).toEqual({
    BAD_SIGNATURE: 1,
    UNKNOWN_MANDATE: 2,
    BINDING_MISMATCH: 3,
    OPENING_MISMATCH: 4,
    FIELD_NOT_PERMITTED: 5,
    FIELD_SET_MISMATCH: 6,
    LIMIT_EXCEEDED: 7,
    FEE_MISMATCH: 8,
    RECIPIENT_MISMATCH: 9,
    TIMESTAMP_ORDER: 10,
    QUOTE_EXPIRED: 11,
    MANDATE_EXPIRED: 12,
    ORDER_RESERVED: 13,
  })
  expect(FIXTURE_DOMAIN).toEqual(order1Bundle.domain)
})

test('checks Foundry fs_permissions for over-breadth (Ruling 14)', () => {
  const foundryToml = readFileSync(new URL('../../../../contracts/foundry.toml', import.meta.url), 'utf8')
  const entries = [...foundryToml.matchAll(/\{\s*access\s*=\s*"([^"]+)",\s*path\s*=\s*"([^"]+)"\s*\}/g)].map(
    ([, access, path]) => ({ access, path }),
  )
  expect(entries).toEqual([
    { access: 'read', path: './VERIFIED.md' },
    { access: 'read', path: '../packages/shared/fixtures/order-fixture.json' },
    { access: 'read', path: '../packages/shared/fixtures/v2' },
    { access: 'write', path: './deployment-manifest.sepolia.json' },
    { access: 'read-write', path: './cache/deployment-manifest.test.json' },
  ])
})

test('refuses invalid family, non-zero fee/recipient in B and C, invalid reasonCode, non-zero artifactHash in A/B, and invalid verdicts', () => {
  expect(isValidFamily(0)).toBe(false)
  expect(isValidFamily(FAMILY_PURCHASING)).toBe(true)
  expect(isValidFamily(FAMILY_SCREENING)).toBe(true)
  expect(isValidFamily(FAMILY_REPORTING)).toBe(true)
  expect(isValidFamily(4)).toBe(false)
  expect(() => assertValidFamily(0)).toThrow(RangeError)
  expect(() => assertMandateFeeForFamily(FAMILY_SCREENING, 1n)).toThrow(RangeError)
  expect(() => assertActionFeeAndRecipientForFamily(FAMILY_SCREENING, 1n, zeroAddress)).toThrow(RangeError)
  expect(() => assertActionFeeAndRecipientForFamily(FAMILY_REPORTING, 0n, anvilAccounts[6])).toThrow(RangeError)
  expect(() => assertArtifactHashForFamily(FAMILY_PURCHASING, order1Bundle.expectedDigests.mandate)).toThrow(RangeError)
  expect(() => assertArtifactHashForFamily(FAMILY_SCREENING, screen1Bundle.expectedDigests.mandate)).toThrow(RangeError)

  expect(isValidRefusalReasonCode(0)).toBe(false)
  expect(isValidRefusalReasonCode(1)).toBe(true)
  expect(isValidRefusalReasonCode(13)).toBe(true)
  expect(isValidRefusalReasonCode(14)).toBe(false)
  expect(() => assertValidRefusalReasonCode(0)).toThrow(RangeError)
  expect(() => assertValidRefusalReasonCode(14)).toThrow(RangeError)

  expect([MATCH, MISMATCH, RELEASE_WITHDRAWAL, HOLD_WITHDRAWAL, DRAFT_WRITTEN]).toEqual([1, 2, 3, 4, 5])
  expect(isValidVerdictCode(0)).toBe(false)
  expect(isValidVerdictCode(6)).toBe(false)
  for (const v of [1, 2, 3, 4, 5]) expect(isValidVerdictCode(v)).toBe(true)
  expect(() => assertValidVerdictCode(0)).toThrow(RangeError)
  expect(() => assertValidVerdictCode(6)).toThrow(RangeError)
  const taskId = screen1Bundle.records.mandate.message.taskId
  expect(() => outcomeCommit(taskId, zeroHash, 0)).toThrow(RangeError)
  expect(() => outcomeCommit(taskId, zeroHash, 6)).toThrow(RangeError)

  // Checked builders refuse each invalid case directly (Ruling 60)
  const screenMandate = typedMessage('Mandate', screen1Bundle.records.mandate.message)
  const screenAction = typedMessage('ActionRecord', screen1Bundle.records.actionRecord.message)
  expect(() => buildMandate(FIXTURE_DOMAIN, { ...screenMandate, family: 0 })).toThrow(RangeError)
  expect(() => buildMandate(FIXTURE_DOMAIN, { ...screenMandate, maxFee: 1n })).toThrow(RangeError)
  expect(() =>
    buildReleaseRefusal(FIXTURE_DOMAIN, {
      taskId,
      releaseRequestHash: screen1Bundle.expectedDigests.releaseRequest,
      reasonCode: 0,
      refusedAt: 1800005015n,
    }),
  ).toThrow(RangeError)
  expect(() => buildActionRecord(FIXTURE_DOMAIN, screenMandate, { ...screenAction, invoicedFee: 1n })).toThrow(RangeError)
  expect(() =>
    buildActionRecord(FIXTURE_DOMAIN, screenMandate, { ...screenAction, payoutRecipient: anvilAccounts[6] }),
  ).toThrow(RangeError)
  expect(() =>
    buildActionRecord(FIXTURE_DOMAIN, screenMandate, { ...screenAction, artifactHash: screenMandate.taskId }),
  ).toThrow(RangeError)
})

test('refuses any undeclared key on a signed envelope or record message (Major 5)', () => {
  const mandate = typedMessage('Mandate', order1Bundle.records.mandate.message)
  expect(() => assertExactRecordKeys('Mandate', { ...mandate, extra: 1 })).toThrow(TypeError)
  expect(() => buildMandate(FIXTURE_DOMAIN, { ...mandate, extra: 1 })).toThrow(TypeError)
  expect(() =>
    assertSignedEnvelopeKeys('Mandate', { ...order1Bundle.records.mandate, undeclared: 'x' }),
  ).toThrow(TypeError)
  expect(() =>
    assertSignedEnvelopeKeys('Mandate', {
      message: { ...order1Bundle.records.mandate.message, undeclared: 1 },
      signature: order1Bundle.records.mandate.signature,
    }),
  ).toThrow(TypeError)
})

test('canonicalizes structured line items under RFC 8785, validates decimal amounts and money keys, and rejects sparse/invalid inputs', () => {
  const line_items = [{ '2': 2, '10': { b: 1e-7, a: ['é', -0] } }]
  expect(canonicalValue('invoice', { ...order1Inputs.invoice, line_items }, 'line_items')).toBe(
    '[{"10":{"a":["é",0],"b":1e-7},"2":2}]',
  )
  expect(canonicalSortedUniqueJson(['😀', 'a', '\uE000', 'a'])).toBe('["a","\uE000","😀"]')
  expect(canonicalValue('withdrawal', screen1Inputs.withdrawal, 'withdrawal_amount')).toBe(
    screen1Inputs.withdrawal.withdrawal_amount,
  )
  expect(canonicalValue('transaction', report1Inputs.transaction, 'txn_amount')).toBe(
    report1Inputs.transaction.txn_amount,
  )

  expect(assertCanonicalDecimalString('40.00')).toBe('40.00')
  expect(assertCanonicalDecimalString('0.00')).toBe('0.00')
  for (const bad of ['40', '040.00', '00.00', '-40.00', '+40.00', '40.0', '40.000', '1,000.00']) {
    expect(() => assertCanonicalDecimalString(bad)).toThrow(TypeError)
    expect(() => canonicalValue('invoice', { ...order1Inputs.invoice, invoice_amount: bad }, 'invoice_amount')).toThrow(
      TypeError,
    )
    expect(() => canonicalValue('withdrawal', { ...screen1Inputs.withdrawal, balance: bad }, 'balance')).toThrow(
      TypeError,
    )
    expect(() =>
      canonicalValue('invoice', { ...order1Inputs.invoice, line_items: [{ unit_price: bad }] }, 'line_items'),
    ).toThrow(TypeError)
  }

  // Ruling 61: money key missing from fixed lineItemMoneyKeys list is refused
  expect(lineItemMoneyKeys).toContain('unit_price')
  expect(() =>
    canonicalValue('invoice', { ...order1Inputs.invoice, line_items: [{ net_price: '40.00' }] }, 'line_items'),
  ).toThrow(TypeError)

  // Minor 9: sparse array and non-RFC-8785 inputs are refused
  // eslint-disable-next-line no-sparse-arrays
  const sparse = [1, , 3]
  expect(() => canonicalJson(sparse)).toThrow(TypeError)
  expect(() => canonicalValue('invoice', { ...order1Inputs.invoice, line_items: sparse }, 'line_items')).toThrow(
    TypeError,
  )
  expect(() => canonicalJson([undefined])).toThrow(TypeError)
  expect(() => canonicalJson(new Date())).toThrow(TypeError)
  expect(() => canonicalValue('invoice', { ...order1Inputs.invoice, line_items: [{ value: Infinity }] }, 'line_items')).toThrow(
    TypeError,
  )
  expect(() => canonicalValue('invoice', { ...order1Inputs.invoice, line_items: [{ value: '\uD800' }] }, 'line_items')).toThrow(
    TypeError,
  )
})

test('split fixture bundles hold no field value, fieldValueSalt, or draft text (Ruling 64)', () => {
  for (const [bundle, inputs] of [
    [order1Bundle, order1Inputs],
    [screen1Bundle, screen1Inputs],
    [report1Bundle, report1Inputs],
  ]) {
    const bundleValues = new Set(collectLeafValues(bundle))
    for (const secretValue of collectLeafValues(inputs)) {
      expect(bundleValues.has(secretValue)).toBe(false)
    }
    expect(Object.hasOwn(bundle, 'invoice')).toBe(false)
    expect(Object.hasOwn(bundle, 'withdrawal')).toBe(false)
    expect(Object.hasOwn(bundle, 'transaction')).toBe(false)
    expect(Object.hasOwn(bundle, 'fieldValueSalts')).toBe(false)
    expect(Object.hasOwn(bundle.openings.result, 'draft')).toBe(false)
  }
})

test('recomputes Order #1 digests, openings, signatures, and agrees byte-for-byte with Foundry', async () => {
  const { domain, records, openings, expectedDigests } = order1Bundle
  const mandateMsg = typedMessage('Mandate', records.mandate.message)
  const { taskId } = records.mandate.message
  const signed = [
    ['mandate', 'Mandate', 0],
    ['alpha', 'QuoteEnvelope', 3],
    ['beta', 'QuoteEnvelope', 4],
    ['acceptance', 'OrderAcceptance', 2],
    ['releaseRequest', 'ReleaseRequest', 2],
    ['deliveryAck', 'DeliveryAck', 4],
    ['releaseReceipt', 'ReleaseReceipt', 1],
    ['actionRecord', 'ActionRecord', 4],
  ]

  const digests = {}
  for (const [key, type, signer] of signed) {
    assertSignedEnvelopeKeys(type, records[key])
    const { message, signature } = records[key]
    digests[key] = buildRecord(domain, type, typedMessage(type, message), mandateMsg).digest
    expect(digests[key]).toBe(expectedDigests[key])
    expect(digests[key]).toBe(agreement.fixtures['order-1'][key].typescript)
    expect(digests[key]).toBe(agreement.fixtures['order-1'][key].foundry)
    expect(await recoverAddress({ hash: digests[key], signature })).toBe(anvilAccounts[signer])
    expect(message.taskId).toBe(taskId)
  }

  expect(records.mandate.message.family).toBe(FAMILY_PURCHASING)
  expect(records.mandate.message.countersignRequired).toBe(false)
  expect(records.mandate.message.humanRoleHash).toBe(humanRoleHash(openings.roleName))
  expect(recordCommitment('invoice', taskId, order1Inputs.invoice, order1Inputs.fieldValueSalts)).toBe(
    records.mandate.message.recordCommitment,
  )
  expect(records.deliveryAck.message.recordCommitment).toBe(records.mandate.message.recordCommitment)
  expect(commitFieldSet(openings.mandate.mandatePolicySalt, openings.mandate.allowedNames)).toBe(
    records.mandate.message.allowedFieldsCommit,
  )
  expect(commitFieldSet(openings.alpha.quoteFieldsSalt, openings.alpha.requiredNames)).toBe(
    records.alpha.message.requiredFieldsCommit,
  )
  expect(commitFieldSet(openings.beta.quoteFieldsSalt, openings.beta.requiredNames)).toBe(
    records.beta.message.requiredFieldsCommit,
  )
  expect(records.acceptance.message.consideredQuotesRoot).toBe(consideredQuotesRoot([digests.alpha, digests.beta]))
  expect(records.deliveryAck.message.deliveryId).toBe(deliveryId(taskId, digests.releaseRequest))
  expect(records.releaseReceipt.message.parentHash).toBe(digests.acceptance)
  expect(records.releaseReceipt.message.approvalHash).toBe(zeroHash)
  expect(records.actionRecord.message.artifactHash).toBe(zeroHash)
  expect(outcomeCommit(taskId, openings.result.resultOutcomeSalt, openings.result.verdictCode)).toBe(
    records.actionRecord.message.outcomeCommit,
  )

  const bundleHash = evidenceBundleHash(
    taskId,
    digests.mandate,
    digests.beta,
    digests.acceptance,
    digests.releaseReceipt,
    digests.actionRecord,
    zeroHash,
  )
  expect(bundleHash).toBe(expectedDigests.evidenceBundleHash)
  expect(bundleHash).toBe(agreement.fixtures['order-1'].evidenceBundleHash.typescript)
  expect(bundleHash).toBe(agreement.fixtures['order-1'].evidenceBundleHash.foundry)
})

test.each([
  ['screen-1', screen1Bundle, screen1Inputs, 'withdrawal', FAMILY_SCREENING, withdrawalFields],
  ['report-1', report1Bundle, report1Inputs, 'transaction', FAMILY_REPORTING, transactionFields],
])('recomputes %s digests, openings, signatures, and agrees byte-for-byte with Foundry', async (name, bundle, inputs, schema, family, fields) => {
  const { domain, records, openings, expectedDigests } = bundle
  const mandateMsg = typedMessage('Mandate', records.mandate.message)
  const { taskId } = records.mandate.message
  const signed = [
    ['mandate', 'Mandate', 0],
    ['releaseRequest', 'ReleaseRequest', 2],
    ['deliveryAck', 'DeliveryAck', 2],
    ['releaseReceipt', 'ReleaseReceipt', 1],
    ['actionRecord', 'ActionRecord', 2],
    ['countersign', 'Countersign', 7],
  ]

  const digests = {}
  for (const [key, type, signer] of signed) {
    assertSignedEnvelopeKeys(type, records[key])
    const { message, signature } = records[key]
    digests[key] = buildRecord(domain, type, typedMessage(type, message), mandateMsg).digest
    expect(digests[key]).toBe(expectedDigests[key])
    expect(digests[key]).toBe(agreement.fixtures[name][key].typescript)
    expect(digests[key]).toBe(agreement.fixtures[name][key].foundry)
    expect(await recoverAddress({ hash: digests[key], signature })).toBe(anvilAccounts[signer])
    expect(message.taskId).toBe(taskId)
  }

  expect(records.mandate.message.family).toBe(family)
  expect(records.mandate.message.maxFee).toBe(0)
  expect(records.mandate.message.maxItems).toBe(1)
  expect(records.mandate.message.maxItemsPerHour).toBe(1)
  expect(records.releaseRequest.message.itemCount).toBe(1)
  expect(records.mandate.message.countersignRequired).toBe(true)
  expect(records.mandate.message.humanRoleHash).toBe(humanRoleHash(openings.roleName))
  expect(recordCommitment(schema, taskId, inputs[schema], inputs.fieldValueSalts)).toBe(
    records.mandate.message.recordCommitment,
  )
  expect(records.deliveryAck.message.recordCommitment).toBe(records.mandate.message.recordCommitment)
  expect(commitFieldSet(openings.mandate.mandatePolicySalt, openings.mandate.allowedNames)).toBe(
    records.mandate.message.allowedFieldsCommit,
  )
  expect(commitFieldSet(openings.releaseRequest.quoteFieldsSalt, openings.releaseRequest.requestedNames)).toBe(
    records.releaseRequest.message.requestedFieldsCommit,
  )
  expect(records.releaseRequest.message.parentHash).toBe(digests.mandate)
  expect(records.releaseReceipt.message.parentHash).toBe(digests.mandate)
  expect(records.releaseReceipt.message.approvalHash).toBe(zeroHash)
  expect(records.deliveryAck.message.deliveryId).toBe(deliveryId(taskId, digests.releaseRequest))
  expect(records.actionRecord.message.invoicedFee).toBe(0)
  expect(records.actionRecord.message.payoutRecipient).toBe(zeroAddress)
  expect(records.actionRecord.message.artifactHash).toBe(
    family === FAMILY_REPORTING ? draftArtifactHash(inputs.draft) : zeroHash,
  )
  expect(outcomeCommit(taskId, openings.result.resultOutcomeSalt, openings.result.verdictCode)).toBe(
    records.actionRecord.message.outcomeCommit,
  )
  expect(records.countersign.message.actionRecordHash).toBe(digests.actionRecord)
  expect(records.countersign.message.registerEntryHash).toBe(
    registerEntryHash(
      openings.registerEntry.name,
      openings.registerEntry.role,
      openings.registerEntry.status,
      BigInt(openings.registerEntry.asOfDate),
    ),
  )

  const leaves = fields.map((field, index) =>
    fieldLeaf(schema, taskId, index, inputs.fieldValueSalts[field], inputs[schema]),
  )
  expect(recordCommitmentFromLeaves(schema, taskId, leaves)).toBe(records.mandate.message.recordCommitment)

  const bundleHash = evidenceBundleHash(
    taskId,
    digests.mandate,
    zeroHash,
    zeroHash,
    digests.releaseReceipt,
    digests.actionRecord,
    digests.countersign,
  )
  expect(bundleHash).toBe(expectedDigests.evidenceBundleHash)
  expect(bundleHash).toBe(agreement.fixtures[name].evidenceBundleHash.typescript)
  expect(bundleHash).toBe(agreement.fixtures[name].evidenceBundleHash.foundry)
})

test('binds field-set commitments across all three fixtures', () => {
  const orderCommitted = commitFieldSet(order1Bundle.openings.beta.quoteFieldsSalt, order1Bundle.openings.beta.requiredNames)
  for (const commit of [
    order1Bundle.records.beta.message.requiredFieldsCommit,
    order1Bundle.records.releaseRequest.message.requestedFieldsCommit,
    order1Bundle.records.deliveryAck.message.releasedFieldsCommit,
    order1Bundle.records.releaseReceipt.message.releasedFieldsCommit,
  ]) {
    expect(commit).toBe(orderCommitted)
  }

  for (const bundle of [screen1Bundle, report1Bundle]) {
    const committed = commitFieldSet(
      bundle.openings.releaseRequest.quoteFieldsSalt,
      bundle.openings.releaseRequest.requestedNames,
    )
    for (const commit of [
      bundle.records.releaseRequest.message.requestedFieldsCommit,
      bundle.records.deliveryAck.message.releasedFieldsCommit,
      bundle.records.releaseReceipt.message.releasedFieldsCommit,
    ]) {
      expect(commit).toBe(committed)
    }
  }
})

test('substituting a DeliveryAck breaks the ReleaseReceipt link', () => {
  const ack = order1Bundle.records.deliveryAck.message
  const receipt = order1Bundle.records.releaseReceipt.message
  expect(buildDeliveryAck(order1Bundle.domain, typedMessage('DeliveryAck', ack)).digest).toBe(receipt.deliveryAckHash)
  expect(
    buildDeliveryAck(order1Bundle.domain, typedMessage('DeliveryAck', { ...ack, ackedAt: ack.ackedAt + 1 })).digest,
  ).not.toBe(receipt.deliveryAckHash)
})

test('substituting the losing quote breaks consideredQuotesRoot', () => {
  const alpha = order1Bundle.records.alpha.message
  const acceptance = order1Bundle.records.acceptance.message
  const root = quote =>
    consideredQuotesRoot([
      order1Bundle.expectedDigests.beta,
      buildQuoteEnvelope(order1Bundle.domain, typedMessage('QuoteEnvelope', quote)).digest,
    ])
  expect(root(alpha)).toBe(acceptance.consideredQuotesRoot)
  expect(root({ ...alpha, fee: alpha.fee + 1 })).not.toBe(acceptance.consideredQuotesRoot)
})

test.each([
  ['screen-1', screen1Bundle],
  ['report-1', report1Bundle],
])('substituting a Countersign or ActionRecord breaks countersign.actionRecordHash on %s', (_name, bundle) => {
  const mandate = typedMessage('Mandate', bundle.records.mandate.message)
  const action = bundle.records.actionRecord.message
  const countersign = bundle.records.countersign.message
  const actionDigest = buildActionRecord(bundle.domain, mandate, typedMessage('ActionRecord', action)).digest
  expect(countersign.actionRecordHash).toBe(actionDigest)
  expect(
    buildActionRecord(bundle.domain, mandate, typedMessage('ActionRecord', { ...action, completedAt: action.completedAt + 1 })).digest,
  ).not.toBe(countersign.actionRecordHash)
  expect(
    buildCountersign(bundle.domain, typedMessage('Countersign', { ...countersign, actionRecordHash: zeroHash })).digest,
  ).not.toBe(bundle.expectedDigests.countersign)
})

test('detects broken later receipt link and uses the last receipt in a multi-receipt bundle (Ruling 50)', () => {
  const first = typedMessage('ReleaseReceipt', screen1Bundle.records.releaseReceipt.message)
  const firstDigest = buildReleaseReceipt(FIXTURE_DOMAIN, first).digest
  const second = {
    ...first,
    parentHash: firstDigest,
    authorizedAt: first.releasedAt + 10n,
    releasedAt: first.releasedAt + 20n,
  }
  const secondDigest = buildReleaseReceipt(FIXTURE_DOMAIN, second).digest
  expect(second.parentHash).toBe(firstDigest)
  expect(second.parentHash).not.toBe(screen1Bundle.expectedDigests.mandate)

  const withLast = evidenceBundleHash(
    first.taskId,
    screen1Bundle.expectedDigests.mandate,
    zeroHash,
    zeroHash,
    secondDigest,
    screen1Bundle.expectedDigests.actionRecord,
    screen1Bundle.expectedDigests.countersign,
  )
  const withFirst = evidenceBundleHash(
    first.taskId,
    screen1Bundle.expectedDigests.mandate,
    zeroHash,
    zeroHash,
    firstDigest,
    screen1Bundle.expectedDigests.actionRecord,
    screen1Bundle.expectedDigests.countersign,
  )
  expect(withLast).not.toBe(withFirst)
})

const orderTimes = {
  issuedAt: BigInt(order1Bundle.records.mandate.message.issuedAt),
  quotedAt: BigInt(order1Bundle.records.beta.message.quotedAt),
  acceptedAt: BigInt(order1Bundle.records.acceptance.message.acceptedAt),
  requestedAt: BigInt(order1Bundle.records.releaseRequest.message.requestedAt),
  authorizedAt: BigInt(order1Bundle.records.releaseReceipt.message.authorizedAt),
  ackedAt: BigInt(order1Bundle.records.deliveryAck.message.ackedAt),
  releasedAt: BigInt(order1Bundle.records.releaseReceipt.message.releasedAt),
  completedAt: BigInt(order1Bundle.records.actionRecord.message.completedAt),
  quoteExpiry: BigInt(order1Bundle.records.beta.message.quoteExpiry),
  expiry: BigInt(order1Bundle.records.mandate.message.expiry),
}

const reportTimes = {
  issuedAt: BigInt(report1Bundle.records.mandate.message.issuedAt),
  requestedAt: BigInt(report1Bundle.records.releaseRequest.message.requestedAt),
  authorizedAt: BigInt(report1Bundle.records.releaseReceipt.message.authorizedAt),
  ackedAt: BigInt(report1Bundle.records.deliveryAck.message.ackedAt),
  releasedAt: BigInt(report1Bundle.records.releaseReceipt.message.releasedAt),
  completedAt: BigInt(report1Bundle.records.actionRecord.message.completedAt),
  signedAt: BigInt(report1Bundle.records.countersign.message.signedAt),
  expiry: BigInt(report1Bundle.records.mandate.message.expiry),
}

test('accepts fixture timestamps, strict approval window (requestedAt < approvedAt < authorizedAt), and inclusive non-approval boundaries', () => {
  expect(validateTimestamps(orderTimes)).toBeNull()
  expect(validateTimestamps(reportTimes)).toBeNull()
  expect(validateTimestamps({ ...reportTimes, approvedAt: reportTimes.requestedAt + 1n })).toBeNull()
  expect(validateTimestamps({ ...reportTimes, approvedAt: reportTimes.requestedAt })).toEqual([
    'requestedAt',
    'approvedAt',
  ])
  expect(validateTimestamps({ ...reportTimes, approvedAt: reportTimes.authorizedAt })).toEqual([
    'approvedAt',
    'authorizedAt',
  ])

  const equal = Object.fromEntries(
    [
      'issuedAt',
      'quotedAt',
      'acceptedAt',
      'requestedAt',
      'authorizedAt',
      'ackedAt',
      'releasedAt',
      'completedAt',
      'signedAt',
      'quoteExpiry',
      'expiry',
    ].map(key => [key, 1n]),
  )
  expect(validateTimestamps(equal)).toBeNull()
})

test.each([
  ['issuedAt', 'quotedAt', orderTimes],
  ['quotedAt', 'acceptedAt', orderTimes],
  ['acceptedAt', 'requestedAt', orderTimes],
  ['issuedAt', 'requestedAt', reportTimes],
  ['requestedAt', 'approvedAt', { ...reportTimes, approvedAt: reportTimes.requestedAt + 5n }],
  ['approvedAt', 'authorizedAt', { ...reportTimes, approvedAt: reportTimes.requestedAt + 5n }],
  ['requestedAt', 'authorizedAt', orderTimes],
  ['authorizedAt', 'ackedAt', orderTimes],
  ['ackedAt', 'releasedAt', orderTimes],
  ['releasedAt', 'completedAt', orderTimes],
  ['completedAt', 'signedAt', reportTimes],
  ['acceptedAt', 'quoteExpiry', orderTimes],
  ['authorizedAt', 'quoteExpiry', orderTimes],
  ['authorizedAt', 'expiry', reportTimes],
])('rejects %s after %s', (left, right, base) => {
  expect(validateTimestamps({ ...base, [right]: base[left] - 1n })).toEqual([left, right])
})

test('verifies pinned signed digest vectors for ReleaseApproval and ReleaseRefusal (Minor 8)', async () => {
  const approvalVec = agreement.auxiliaryVectors.releaseApproval
  const refusalVec = agreement.auxiliaryVectors.releaseRefusal

  const builtApproval = buildReleaseApproval(FIXTURE_DOMAIN, typedMessage('ReleaseApproval', approvalVec.message))
  expect(builtApproval.digest).toBe(approvalVec.expectedDigest)
  expect(await recoverAddress({ hash: builtApproval.digest, signature: approvalVec.signature })).toBe(approvalVec.signer)

  const builtRefusal = buildReleaseRefusal(FIXTURE_DOMAIN, typedMessage('ReleaseRefusal', refusalVec.message))
  expect(builtRefusal.digest).toBe(refusalVec.expectedDigest)
  expect(await recoverAddress({ hash: builtRefusal.digest, signature: refusalVec.signature })).toBe(refusalVec.signer)
})

test('exposes the @euthyna/shared/v2 package entry point and passes strict typecheck', () => {
  expect(v2Entry.FIXTURE_DOMAIN).toEqual(FIXTURE_DOMAIN)
  expect(v2Entry.buildMandate).toBeTypeOf('function')
  const run = spawnSync('tsc', ['-p', 'test/v2/tsconfig.json'], { encoding: 'utf8' })
  expect(run.stdout + run.stderr).toBe('')
  expect(run.status).toBe(0)
}, 30000)
