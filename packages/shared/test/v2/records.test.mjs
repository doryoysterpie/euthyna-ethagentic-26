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
  assertValidRefusalReasonCode,
  isValidRefusalReasonCode,
  RELEASE_WITHDRAWAL,
  TAG_DELIVERY,
  TAG_EVIDENCE,
  TAG_FIELDS,
  TAG_OUTCOME,
  TAG_QUOTES,
  TAG_RECORD,
  TAG_VAL,
  assertActionFeeAndRecipientForFamily,
  assertCanonicalDecimalString,
  assertMandateFeeForFamily,
  assertValidFamily,
  canonicalSortedUniqueJson,
  canonicalValue,
  commitFieldSet,
  consideredQuotesRoot,
  deliveryId,
  evidenceBundleHash,
  fieldLeaf,
  hashRecord,
  hashText,
  humanRoleHash,
  invoiceFields,
  isValidFamily,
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
const order1 = readJson('../../fixtures/v2/order-1.json')
const screen1 = readJson('../../fixtures/v2/screen-1.json')
const report1 = readJson('../../fixtures/v2/report-1.json')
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

test('exports the seven v2 tags, ten EIP-712 record types, family codes, and verdict codes', () => {
  expect(TAG_VAL).toBe(hashText('SV_VAL_V1'))
  expect(TAG_RECORD).toBe(hashText('SV_RECORD_V1'))
  expect(TAG_FIELDS).toBe(hashText('SV_FIELDS_V1'))
  expect(TAG_OUTCOME).toBe(hashText('SV_OUTCOME_V1'))
  expect(TAG_QUOTES).toBe(hashText('SV_QUOTES_V1'))
  expect(TAG_DELIVERY).toBe(hashText('SV_DELIVERY_V1'))
  expect(TAG_EVIDENCE).toBe(hashText('SV_EVIDENCE_V1'))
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
  expect([MATCH, MISMATCH, RELEASE_WITHDRAWAL, HOLD_WITHDRAWAL, DRAFT_WRITTEN]).toEqual([1, 2, 3, 4, 5])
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
  expect(isValidRefusalReasonCode(0)).toBe(false)
  expect(isValidRefusalReasonCode(1)).toBe(true)
  expect(isValidRefusalReasonCode(13)).toBe(true)
  expect(isValidRefusalReasonCode(14)).toBe(false)
  expect(() => assertValidRefusalReasonCode(0)).toThrow(RangeError)
  expect(() => assertValidRefusalReasonCode(14)).toThrow(RangeError)
  expect(FIXTURE_DOMAIN).toEqual(order1.domain)
})

test('validates agent family codes and refuses zero and out-of-range values', () => {
  expect(isValidFamily(0)).toBe(false)
  expect(isValidFamily(FAMILY_PURCHASING)).toBe(true)
  expect(isValidFamily(FAMILY_SCREENING)).toBe(true)
  expect(isValidFamily(FAMILY_REPORTING)).toBe(true)
  expect(isValidFamily(4)).toBe(false)
  expect(() => assertValidFamily(0)).toThrow(RangeError)
  expect(() => assertValidFamily(4)).toThrow(RangeError)
  expect(() => assertMandateFeeForFamily(FAMILY_PURCHASING, 5000000n)).not.toThrow()
  expect(() => assertMandateFeeForFamily(FAMILY_SCREENING, 0n)).not.toThrow()
  expect(() => assertMandateFeeForFamily(FAMILY_REPORTING, 0n)).not.toThrow()
  expect(() => assertMandateFeeForFamily(FAMILY_SCREENING, 1n)).toThrow(RangeError)
  expect(() => assertMandateFeeForFamily(FAMILY_REPORTING, 1n)).toThrow(RangeError)
  expect(() => assertActionFeeAndRecipientForFamily(FAMILY_PURCHASING, 4000000n, anvilAccounts[6])).not.toThrow()
  expect(() => assertActionFeeAndRecipientForFamily(FAMILY_SCREENING, 0n, zeroAddress)).not.toThrow()
  expect(() => assertActionFeeAndRecipientForFamily(FAMILY_REPORTING, 0n, zeroAddress)).not.toThrow()
  expect(() => assertActionFeeAndRecipientForFamily(FAMILY_SCREENING, 1n, zeroAddress)).toThrow(RangeError)
  expect(() => assertActionFeeAndRecipientForFamily(FAMILY_REPORTING, 0n, anvilAccounts[6])).toThrow(RangeError)
})

test('canonicalizes structured line items under RFC 8785 and sorts unique field names by UTF-8 bytes', () => {
  const line_items = [{ '2': 2, '10': { b: 1e-7, a: ['é', -0] } }]
  expect(canonicalValue('invoice', { ...order1.invoice, line_items }, 'line_items')).toBe(
    '[{"10":{"a":["é",0],"b":1e-7},"2":2}]',
  )
  expect(canonicalSortedUniqueJson(['😀', 'a', '\uE000', 'a'])).toBe('["a","\uE000","😀"]')
  expect(canonicalValue('withdrawal', screen1.withdrawal, 'withdrawal_amount')).toBe(screen1.withdrawal.withdrawal_amount)
  expect(canonicalValue('transaction', report1.transaction, 'txn_amount')).toBe(report1.transaction.txn_amount)
  expect(() => canonicalValue('invoice', { ...order1.invoice, line_items: [{ value: Infinity }] }, 'line_items')).toThrow()
  expect(() => canonicalValue('invoice', { ...order1.invoice, line_items: [{ value: '\uD800' }] }, 'line_items')).toThrow()
  expect(assertCanonicalDecimalString('40.00')).toBe('40.00')
  expect(assertCanonicalDecimalString('0.00')).toBe('0.00')
  expect(canonicalValue('invoice', { ...order1.invoice, invoice_amount: '40.00' }, 'invoice_amount')).toBe('40.00')
  for (const bad of ['40', '040.00', '00.00', '-40.00', '+40.00', '40.0', '40.000', '1,000.00']) {
    expect(() => assertCanonicalDecimalString(bad)).toThrow(TypeError)
    expect(() => canonicalValue('invoice', { ...order1.invoice, invoice_amount: bad }, 'invoice_amount')).toThrow(TypeError)
    expect(() => canonicalValue('withdrawal', { ...screen1.withdrawal, withdrawal_amount: bad }, 'withdrawal_amount')).toThrow(TypeError)
    expect(() => canonicalValue('transaction', { ...report1.transaction, txn_amount: bad }, 'txn_amount')).toThrow(TypeError)
  }
})

test('recomputes Order #1 digests, openings, signatures, and agrees byte-for-byte with Foundry', async () => {
  const { domain, records, openings, expectedDigests } = order1
  const mandateMsg = records.mandate.message
  const { taskId } = mandateMsg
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
    const { message, signature } = records[key]
    digests[key] = hashRecord(domain, type, typedMessage(type, message))
    expect(digests[key]).toBe(expectedDigests[key])
    expect(digests[key]).toBe(agreement.fixtures['order-1'][key].typescript)
    expect(digests[key]).toBe(agreement.fixtures['order-1'][key].foundry)
    expect(await recoverAddress({ hash: digests[key], signature })).toBe(anvilAccounts[signer])
    expect(message.taskId).toBe(taskId)
  }

  expect(mandateMsg.family).toBe(FAMILY_PURCHASING)
  expect(mandateMsg.countersignRequired).toBe(false)
  expect(mandateMsg.humanRoleHash).toBe(humanRoleHash(openings.roleName))
  expect(recordCommitment('invoice', taskId, order1.invoice, order1.fieldValueSalts)).toBe(mandateMsg.recordCommitment)
  expect(records.deliveryAck.message.recordCommitment).toBe(mandateMsg.recordCommitment)
  expect(commitFieldSet(openings.mandate.mandatePolicySalt, openings.mandate.allowedNames)).toBe(
    mandateMsg.allowedFieldsCommit,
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
  ['screen-1', screen1, 'withdrawal', FAMILY_SCREENING, withdrawalFields],
  ['report-1', report1, 'transaction', FAMILY_REPORTING, transactionFields],
])('recomputes %s digests, openings, signatures, and agrees byte-for-byte with Foundry', async (name, fixture, schema, family, fields) => {
  const { domain, records, openings, expectedDigests } = fixture
  const mandateMsg = records.mandate.message
  const { taskId } = mandateMsg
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
    const { message, signature } = records[key]
    digests[key] = hashRecord(domain, type, typedMessage(type, message))
    expect(digests[key]).toBe(expectedDigests[key])
    expect(digests[key]).toBe(agreement.fixtures[name][key].typescript)
    expect(digests[key]).toBe(agreement.fixtures[name][key].foundry)
    expect(await recoverAddress({ hash: digests[key], signature })).toBe(anvilAccounts[signer])
    expect(message.taskId).toBe(taskId)
  }

  expect(mandateMsg.family).toBe(family)
  expect(mandateMsg.maxFee).toBe(0)
  expect(mandateMsg.countersignRequired).toBe(true)
  expect(mandateMsg.humanRoleHash).toBe(humanRoleHash(openings.roleName))
  expect(recordCommitment(schema, taskId, fixture[schema], fixture.fieldValueSalts)).toBe(mandateMsg.recordCommitment)
  expect(records.deliveryAck.message.recordCommitment).toBe(mandateMsg.recordCommitment)
  expect(commitFieldSet(openings.mandate.mandatePolicySalt, openings.mandate.allowedNames)).toBe(
    mandateMsg.allowedFieldsCommit,
  )
  expect(commitFieldSet(openings.releaseRequest.requestFieldsSalt, openings.releaseRequest.requestedNames)).toBe(
    records.releaseRequest.message.requestedFieldsCommit,
  )
  expect(records.releaseRequest.message.parentHash).toBe(digests.mandate)
  expect(records.releaseReceipt.message.parentHash).toBe(digests.mandate)
  expect(records.releaseReceipt.message.approvalHash).toBe(zeroHash)
  expect(records.deliveryAck.message.deliveryId).toBe(deliveryId(taskId, digests.releaseRequest))
  expect(records.actionRecord.message.invoicedFee).toBe(0)
  expect(records.actionRecord.message.payoutRecipient).toBe(zeroAddress)
  expect(records.actionRecord.message.artifactHash).toBe(
    family === FAMILY_REPORTING ? hashText(openings.result.draft) : zeroHash,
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
    fieldLeaf(schema, taskId, index, fixture.fieldValueSalts[field], fixture[schema]),
  )
  expect(recordCommitmentFromLeaves(schema, taskId, leaves)).toBe(mandateMsg.recordCommitment)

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
  const orderCommitted = commitFieldSet(order1.openings.beta.quoteFieldsSalt, order1.openings.beta.requiredNames)
  for (const commit of [
    order1.records.beta.message.requiredFieldsCommit,
    order1.records.releaseRequest.message.requestedFieldsCommit,
    order1.records.deliveryAck.message.releasedFieldsCommit,
    order1.records.releaseReceipt.message.releasedFieldsCommit,
  ]) {
    expect(commit).toBe(orderCommitted)
  }

  for (const fixture of [screen1, report1]) {
    const committed = commitFieldSet(
      fixture.openings.releaseRequest.requestFieldsSalt,
      fixture.openings.releaseRequest.requestedNames,
    )
    for (const commit of [
      fixture.records.releaseRequest.message.requestedFieldsCommit,
      fixture.records.deliveryAck.message.releasedFieldsCommit,
      fixture.records.releaseReceipt.message.releasedFieldsCommit,
    ]) {
      expect(commit).toBe(committed)
    }
  }
})

test('substituting a DeliveryAck breaks the ReleaseReceipt link', () => {
  const ack = order1.records.deliveryAck.message
  const receipt = order1.records.releaseReceipt.message
  expect(hashRecord(order1.domain, 'DeliveryAck', typedMessage('DeliveryAck', ack))).toBe(receipt.deliveryAckHash)
  expect(
    hashRecord(order1.domain, 'DeliveryAck', typedMessage('DeliveryAck', { ...ack, ackedAt: ack.ackedAt + 1 })),
  ).not.toBe(receipt.deliveryAckHash)
})

test('substituting the losing quote breaks consideredQuotesRoot', () => {
  const alpha = order1.records.alpha.message
  const acceptance = order1.records.acceptance.message
  const root = quote =>
    consideredQuotesRoot([
      order1.expectedDigests.beta,
      hashRecord(order1.domain, 'QuoteEnvelope', typedMessage('QuoteEnvelope', quote)),
    ])
  expect(root(alpha)).toBe(acceptance.consideredQuotesRoot)
  expect(root({ ...alpha, fee: alpha.fee + 1 })).not.toBe(acceptance.consideredQuotesRoot)
})

test.each([
  ['screen-1', screen1],
  ['report-1', report1],
])('substituting a Countersign or ActionRecord breaks countersign.actionRecordHash on %s', (_name, fixture) => {
  const action = fixture.records.actionRecord.message
  const countersign = fixture.records.countersign.message
  const actionDigest = hashRecord(fixture.domain, 'ActionRecord', typedMessage('ActionRecord', action))
  expect(countersign.actionRecordHash).toBe(actionDigest)
  expect(
    hashRecord(
      fixture.domain,
      'ActionRecord',
      typedMessage('ActionRecord', { ...action, completedAt: action.completedAt + 1 }),
    ),
  ).not.toBe(countersign.actionRecordHash)
  expect(
    hashRecord(
      fixture.domain,
      'Countersign',
      typedMessage('Countersign', { ...countersign, actionRecordHash: zeroHash }),
    ),
  ).not.toBe(fixture.expectedDigests.countersign)
})

const orderTimes = {
  issuedAt: BigInt(order1.records.mandate.message.issuedAt),
  quotedAt: BigInt(order1.records.beta.message.quotedAt),
  acceptedAt: BigInt(order1.records.acceptance.message.acceptedAt),
  requestedAt: BigInt(order1.records.releaseRequest.message.requestedAt),
  authorizedAt: BigInt(order1.records.releaseReceipt.message.authorizedAt),
  ackedAt: BigInt(order1.records.deliveryAck.message.ackedAt),
  releasedAt: BigInt(order1.records.releaseReceipt.message.releasedAt),
  completedAt: BigInt(order1.records.actionRecord.message.completedAt),
  quoteExpiry: BigInt(order1.records.beta.message.quoteExpiry),
  expiry: BigInt(order1.records.mandate.message.expiry),
}

const reportTimes = {
  issuedAt: BigInt(report1.records.mandate.message.issuedAt),
  requestedAt: BigInt(report1.records.releaseRequest.message.requestedAt),
  authorizedAt: BigInt(report1.records.releaseReceipt.message.authorizedAt),
  ackedAt: BigInt(report1.records.deliveryAck.message.ackedAt),
  releasedAt: BigInt(report1.records.releaseReceipt.message.releasedAt),
  completedAt: BigInt(report1.records.actionRecord.message.completedAt),
  signedAt: BigInt(report1.records.countersign.message.signedAt),
  expiry: BigInt(report1.records.mandate.message.expiry),
}

test('accepts fixture timestamps, optional approval window, and inclusive boundaries', () => {
  expect(validateTimestamps(orderTimes)).toBeNull()
  expect(validateTimestamps(reportTimes)).toBeNull()
  expect(validateTimestamps({ ...reportTimes, approvedAt: reportTimes.requestedAt })).toBeNull()
  expect(validateTimestamps({ ...reportTimes, approvedAt: reportTimes.authorizedAt })).toBeNull()
  const equal = Object.fromEntries(
    [
      'issuedAt',
      'quotedAt',
      'acceptedAt',
      'requestedAt',
      'approvedAt',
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

test('computes ReleaseApproval and ReleaseRefusal typed digests', () => {
  const approvalDigest = hashRecord(FIXTURE_DOMAIN, 'ReleaseApproval', {
    taskId: screen1.records.mandate.message.taskId,
    releaseRequestHash: screen1.expectedDigests.releaseRequest,
    approvedItems: 1,
    approvedAt: 1800005015n,
  })
  const refusalDigest = hashRecord(FIXTURE_DOMAIN, 'ReleaseRefusal', {
    taskId: screen1.records.mandate.message.taskId,
    releaseRequestHash: screen1.expectedDigests.releaseRequest,
    reasonCode: 1,
    refusedAt: 1800005015n,
  })
  const refusalChanged = hashRecord(FIXTURE_DOMAIN, 'ReleaseRefusal', {
    taskId: screen1.records.mandate.message.taskId,
    releaseRequestHash: screen1.expectedDigests.releaseRequest,
    reasonCode: 2,
    refusedAt: 1800005015n,
  })
  expect(approvalDigest).toMatch(/^0x[0-9a-f]{64}$/)
  expect(refusalDigest).toMatch(/^0x[0-9a-f]{64}$/)
  expect(approvalDigest).not.toBe(refusalDigest)
  expect(refusalChanged).not.toBe(refusalDigest)
})

test('exposes the @euthyna/shared/v2 package entry point and passes strict typecheck', () => {
  expect(v2Entry.FIXTURE_DOMAIN).toEqual(FIXTURE_DOMAIN)
  expect(v2Entry.hashRecord).toBeTypeOf('function')
  const run = spawnSync('tsc', ['-p', 'test/v2/tsconfig.json'], { encoding: 'utf8' })
  expect(run.stdout + run.stderr).toBe('')
  expect(run.status).toBe(0)
}, 30000)
