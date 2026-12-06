import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  assertBundleRecordKeys,
  assertCanonicalDecimalString,
  assertExactRecordKeys,
  assertMandateFeeForFamily,
  assertReleaseRequestOpeningKeys,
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
  expectedRecordKeysByFamily,
  fieldLeaf,
  humanRoleHash,
  invoiceFields,
  isValidFamily,
  isValidRefusalReasonCode,
  isValidVerdictCode,
  lineItemKeys,
  lineItemMoneyKeys,
  lineItemNonMoneyKeys,
  outcomeCommit,
  parseJsonSafeUint,
  parseRecordMessageFromJson,
  recordCommitment,
  recordTypes,
  registerEntryHash,
  transactionFields,
  validateTimestamps,
  verifyReceiptChain,
  withdrawalFields,
} from '../../src/v2/index.ts'

const readJson = relPath => JSON.parse(readFileSync(new URL(relPath, import.meta.url), 'utf8'))
const readRaw = relPath => readFileSync(new URL(relPath, import.meta.url), 'utf8')
const fixturesDirUrl = new URL('../../fixtures/v2/', import.meta.url)
const fixtureUrl = name => new URL(name, fixturesDirUrl)

// Major 3 (Ruling 64): bundle verification never loads *.test-inputs.json at top level.
const order1Bundle = readJson('../../fixtures/v2/order-1.bundle.json')
const screen1Bundle = readJson('../../fixtures/v2/screen-1.bundle.json')
const report1Bundle = readJson('../../fixtures/v2/report-1.bundle.json')
const agreement = readJson('./digest-agreement.json')

const MNEMONIC = 'test test test test test test test test test test test junk'
const anvilAccounts = Array.from({ length: 8 }, (_, addressIndex) => mnemonicToAccount(MNEMONIC, { addressIndex }).address)

const builders = {
  Mandate: (domain, message) => buildMandate(domain, message),
  QuoteEnvelope: (domain, message, mandate) => buildQuoteEnvelope(domain, mandate, message),
  OrderAcceptance: (domain, message, mandate) => buildOrderAcceptance(domain, mandate, message),
  ReleaseRequest: (domain, message) => buildReleaseRequest(domain, message),
  DeliveryAck: (domain, message) => buildDeliveryAck(domain, message),
  ReleaseReceipt: (domain, message) => buildReleaseReceipt(domain, message),
  Countersign: (domain, message) => buildCountersign(domain, message),
  ReleaseApproval: (domain, message) => buildReleaseApproval(domain, message),
  ReleaseRefusal: (domain, message) => buildReleaseRefusal(domain, message),
  ActionRecord: (domain, message, mandate) => buildActionRecord(domain, mandate, message),
}

function buildRecord(domain, type, message, mandate) {
  return builders[type](domain, message, mandate)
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

function collectTsFiles(dirUrl) {
  const files = []
  for (const entry of readdirSync(dirUrl, { withFileTypes: true })) {
    const childUrl = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dirUrl)
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(childUrl))
    } else if (entry.name.endsWith('.ts')) {
      files.push(childUrl)
    }
  }
  return files
}

function assertNoTestInputLeakage(bundleRawTexts, inputObjects) {
  const leafSets = bundleRawTexts.map(raw => new Set(collectLeafValues(JSON.parse(raw))))
  for (const inputObj of inputObjects) {
    for (const secretValue of collectLeafValues(inputObj)) {
      for (const leafSet of leafSets) {
        expect(leafSet.has(secretValue)).toBe(false)
      }
      if (typeof secretValue === 'string' && secretValue.length > 0) {
        for (const rawText of bundleRawTexts) {
          expect(rawText.includes(secretValue)).toBe(false)
        }
      } else if (typeof secretValue === 'number') {
        const digits = String(secretValue)
        if (digits.length >= 4) {
          for (const rawText of bundleRawTexts) {
            expect(rawText.includes(digits)).toBe(false)
          }
        } else {
          // Synthetic customer numbers under 4 digits (e.g. line-item quantity 10) are not public;
          // check JSON token boundaries as well as parsed leaf values because 2-digit runs match hex/timestamps.
          const tokenBoundary = new RegExp('(?<![0-9a-zA-Z])' + digits + '(?![0-9a-zA-Z])')
          for (const rawText of bundleRawTexts) {
            expect(tokenBoundary.test(rawText)).toBe(false)
          }
        }
      }
    }
  }
}

async function verifyBundleWithoutInputs(fixtureName, bundle) {
  const { domain, records, openings, expectedDigests } = bundle
  parseJsonSafeUint(domain.chainId, 'domain.chainId')
  const mandateMsg = parseRecordMessageFromJson('Mandate', records.mandate.message)
  assertBundleRecordKeys(mandateMsg.family, records, { countersignRequired: mandateMsg.countersignRequired })
  if (openings.releaseRequest) {
    assertReleaseRequestOpeningKeys(openings.releaseRequest)
  }
  const { taskId } = mandateMsg

  const isPurchasing = mandateMsg.family === FAMILY_PURCHASING
  const signed = isPurchasing
    ? [
        ['mandate', 'Mandate', 0],
        ['alpha', 'QuoteEnvelope', 3],
        ['beta', 'QuoteEnvelope', 4],
        ['acceptance', 'OrderAcceptance', 2],
        ['releaseRequest', 'ReleaseRequest', 2],
        ['deliveryAck', 'DeliveryAck', 4],
        ['releaseReceipt', 'ReleaseReceipt', 1],
        ['actionRecord', 'ActionRecord', 4],
      ]
    : [
        ['mandate', 'Mandate', 0],
        ['releaseRequest', 'ReleaseRequest', 2],
        ['deliveryAck', 'DeliveryAck', 2],
        ['releaseReceipt', 'ReleaseReceipt', 1],
        ['actionRecord', 'ActionRecord', 2],
        ['countersign', 'Countersign', 7],
      ]

  const digests = {}
  const parsed = {}
  for (const [key, type, signer] of signed) {
    assertSignedEnvelopeKeys(type, records[key])
    const typed = parseRecordMessageFromJson(type, records[key].message)
    parsed[key] = typed
    digests[key] = buildRecord(domain, type, typed, mandateMsg).digest
    expect(digests[key]).toBe(expectedDigests[key])
    expect(digests[key]).toBe(agreement.fixtures[fixtureName][key].typescript)
    expect(digests[key]).toBe(agreement.fixtures[fixtureName][key].foundry)
    expect(await recoverAddress({ hash: digests[key], signature: records[key].signature })).toBe(anvilAccounts[signer])
    expect(typed.taskId).toBe(taskId)
  }

  expect(mandateMsg.humanRoleHash).toBe(humanRoleHash(openings.roleName))
  expect(parsed.deliveryAck.recordCommitment).toBe(mandateMsg.recordCommitment)
  expect(commitFieldSet(openings.mandate.mandatePolicySalt, openings.mandate.allowedNames)).toBe(
    mandateMsg.allowedFieldsCommit,
  )
  expect(parsed.deliveryAck.releaseRequestHash).toBe(digests.releaseRequest)
  expect(parsed.deliveryAck.deliveryId).toBe(deliveryId(taskId, digests.releaseRequest))
  expect(parsed.releaseReceipt.releaseRequestHash).toBe(digests.releaseRequest)
  expect(parsed.releaseReceipt.deliveryId).toBe(parsed.deliveryAck.deliveryId)
  expect(parsed.releaseReceipt.deliveryAckHash).toBe(digests.deliveryAck)
  expect(parsed.releaseReceipt.approvalHash).toBe(zeroHash)
  expect(parsed.actionRecord.releaseReceiptHash).toBe(digests.releaseReceipt)
  verifyReceiptChain(domain, parsed.releaseRequest.parentHash, [parsed.releaseReceipt], parsed.actionRecord.releaseReceiptHash)
  const verdictCode = parseJsonSafeUint(openings.result.verdictCode, 'openings.result.verdictCode')
  expect(outcomeCommit(taskId, openings.result.resultOutcomeSalt, verdictCode)).toBe(parsed.actionRecord.outcomeCommit)

  if (isPurchasing) {
    expect(mandateMsg.countersignRequired).toBe(false)
    expect(parsed.alpha.mandateHash).toBe(digests.mandate)
    expect(parsed.beta.mandateHash).toBe(digests.mandate)
    expect(parsed.acceptance.mandateHash).toBe(digests.mandate)
    expect(parsed.acceptance.selectedQuoteHash).toBe(digests.beta)
    expect(parsed.acceptance.consideredQuotesRoot).toBe(consideredQuotesRoot([digests.alpha, digests.beta]))
    expect(commitFieldSet(openings.alpha.quoteFieldsSalt, openings.alpha.requiredNames)).toBe(
      parsed.alpha.requiredFieldsCommit,
    )
    const committedBeta = commitFieldSet(openings.beta.quoteFieldsSalt, openings.beta.requiredNames)
    expect(parsed.beta.requiredFieldsCommit).toBe(committedBeta)
    expect(parsed.releaseRequest.requestedFieldsCommit).toBe(committedBeta)
    expect(parsed.deliveryAck.releasedFieldsCommit).toBe(committedBeta)
    expect(parsed.releaseReceipt.releasedFieldsCommit).toBe(committedBeta)
    expect(parsed.releaseRequest.parentHash).toBe(digests.acceptance)
    expect(parsed.releaseReceipt.parentHash).toBe(digests.acceptance)
    expect(parsed.beta.fee).toBe(parsed.acceptance.agreedFee)
    expect(parsed.actionRecord.invoicedFee).toBe(parsed.acceptance.agreedFee)
    expect(parsed.beta.fee <= mandateMsg.maxFee).toBe(true)
    expect(parsed.beta.payoutRecipient).toBe(parsed.acceptance.payoutRecipient)
    expect(parsed.actionRecord.payoutRecipient).toBe(parsed.acceptance.payoutRecipient)
    expect(parsed.actionRecord.artifactHash).toBe(zeroHash)
  } else {
    expect(mandateMsg.countersignRequired).toBe(true)
    expect(mandateMsg.maxFee).toBe(0n)
    expect(parsed.actionRecord.invoicedFee).toBe(0n)
    expect(parsed.actionRecord.payoutRecipient).toBe(zeroAddress)
    const committedRequest = commitFieldSet(openings.releaseRequest.quoteFieldsSalt, openings.releaseRequest.requestedNames)
    expect(parsed.releaseRequest.requestedFieldsCommit).toBe(committedRequest)
    expect(parsed.deliveryAck.releasedFieldsCommit).toBe(committedRequest)
    expect(parsed.releaseReceipt.releasedFieldsCommit).toBe(committedRequest)
    expect(parsed.releaseRequest.parentHash).toBe(digests.mandate)
    expect(parsed.releaseReceipt.parentHash).toBe(digests.mandate)
    expect(parsed.countersign.actionRecordHash).toBe(digests.actionRecord)
    const asOfDate = BigInt(parseJsonSafeUint(openings.registerEntry.asOfDate, 'openings.registerEntry.asOfDate'))
    expect(
      registerEntryHash(openings.registerEntry.name, openings.registerEntry.role, openings.registerEntry.status, asOfDate),
    ).toBe(parsed.countersign.registerEntryHash)
    if (mandateMsg.family === FAMILY_REPORTING) {
      expect(parsed.actionRecord.artifactHash).not.toBe(zeroHash)
    } else {
      expect(parsed.actionRecord.artifactHash).toBe(zeroHash)
    }
  }

  const bundleHash = evidenceBundleHash(
    taskId,
    digests.mandate,
    isPurchasing ? digests.beta : zeroHash,
    isPurchasing ? digests.acceptance : zeroHash,
    digests.releaseReceipt,
    digests.actionRecord,
    isPurchasing ? zeroHash : digests.countersign,
  )
  expect(bundleHash).toBe(expectedDigests.evidenceBundleHash)
  expect(bundleHash).toBe(agreement.fixtures[fixtureName].evidenceBundleHash.typescript)
  expect(bundleHash).toBe(agreement.fixtures[fixtureName].evidenceBundleHash.foundry)
}

test('exports only checked builders (no raw hash functions) and omits TAG_ACTION across src/v2 subfolders and Solidity', () => {
  expect(Object.hasOwn(v2Entry, 'hashRecord')).toBe(false)
  expect(Object.hasOwn(v2Entry, 'hashText')).toBe(false)
  expect(Object.hasOwn(v2Entry, 'TAG_ACTION')).toBe(false)

  const v2SrcDir = new URL('../../src/v2/', import.meta.url)
  const tsFiles = collectTsFiles(v2SrcDir)
  expect(tsFiles.length).toBeGreaterThanOrEqual(4)
  for (const fileUrl of tsFiles) {
    const tsSource = readFileSync(fileUrl, 'utf8')
    expect(tsSource).not.toMatch(/\bTAG_ACTION\b/)
    expect(tsSource).not.toMatch(/\bexport\s+(?:async\s+)?function\s+hashRecord\b/)
  }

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

test('checks normalized forge config --json fs_permissions for over-breadth (Ruling 14, Minor 7)', () => {
  const run = spawnSync('forge', ['config', '--json'], {
    cwd: new URL('../../../../contracts', import.meta.url),
    encoding: 'utf8',
  })
  expect(run.status).toBe(0)
  const config = JSON.parse(run.stdout)
  expect(config.fs_permissions).toEqual([
    { access: 'read', path: './VERIFIED.md' },
    { access: 'read', path: '../packages/shared/fixtures/order-fixture.json' },
    { access: 'read', path: '../packages/shared/fixtures/v2' },
    { access: 'write', path: './deployment-manifest.sepolia.json' },
    { access: true, path: './cache/deployment-manifest.test.json' },
  ])
})

test('refuses invalid family, non-zero fee/recipient in B and C, cross-task and wrong-family records, case-insensitive taskId bytes, invalid reasonCode, non-zero artifactHash in A/B, and invalid verdicts', () => {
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

  const orderMandate = parseRecordMessageFromJson('Mandate', order1Bundle.records.mandate.message)
  const orderAlpha = parseRecordMessageFromJson('QuoteEnvelope', order1Bundle.records.alpha.message)
  const orderAcceptance = parseRecordMessageFromJson('OrderAcceptance', order1Bundle.records.acceptance.message)
  const orderAction = parseRecordMessageFromJson('ActionRecord', order1Bundle.records.actionRecord.message)
  const screenMandate = parseRecordMessageFromJson('Mandate', screen1Bundle.records.mandate.message)
  const screenAction = parseRecordMessageFromJson('ActionRecord', screen1Bundle.records.actionRecord.message)
  const reportMandate = parseRecordMessageFromJson('Mandate', report1Bundle.records.mandate.message)

  // Checked builders refuse each invalid case directly (Ruling 60)
  expect(() => buildMandate(FIXTURE_DOMAIN, { ...screenMandate, family: 0 })).toThrow(RangeError)
  expect(() => buildMandate(FIXTURE_DOMAIN, { ...screenMandate, maxFee: 1n })).toThrow(RangeError)
  expect(() =>
    buildReleaseRefusal(FIXTURE_DOMAIN, {
      taskId,
      releaseRequestHash: screen1Bundle.expectedDigests.releaseRequest,
      reasonCode: 0,
      refusedAt: 5000000000n,
    }),
  ).toThrow(RangeError)
  expect(() => buildActionRecord(FIXTURE_DOMAIN, screenMandate, { ...screenAction, invoicedFee: 1n })).toThrow(RangeError)
  expect(() =>
    buildActionRecord(FIXTURE_DOMAIN, screenMandate, { ...screenAction, payoutRecipient: anvilAccounts[6] }),
  ).toThrow(RangeError)
  expect(() =>
    buildActionRecord(FIXTURE_DOMAIN, screenMandate, { ...screenAction, artifactHash: screenMandate.taskId }),
  ).toThrow(RangeError)

  // Major 1 (Ruling 60): cross-task and wrong-family checks on QuoteEnvelope, OrderAcceptance, ActionRecord
  expect(() => buildActionRecord(FIXTURE_DOMAIN, orderMandate, screenAction)).toThrow(RangeError)
  expect(() =>
    buildQuoteEnvelope(FIXTURE_DOMAIN, screenMandate, { ...orderAlpha, taskId: screenMandate.taskId }),
  ).toThrow(RangeError)
  expect(() =>
    buildQuoteEnvelope(FIXTURE_DOMAIN, reportMandate, { ...orderAlpha, taskId: reportMandate.taskId }),
  ).toThrow(RangeError)
  expect(() => buildQuoteEnvelope(FIXTURE_DOMAIN, orderMandate, { ...orderAlpha, taskId: screenMandate.taskId })).toThrow(
    RangeError,
  )
  expect(() =>
    buildOrderAcceptance(FIXTURE_DOMAIN, screenMandate, { ...orderAcceptance, taskId: screenMandate.taskId }),
  ).toThrow(RangeError)
  expect(() =>
    buildOrderAcceptance(FIXTURE_DOMAIN, reportMandate, { ...orderAcceptance, taskId: reportMandate.taskId }),
  ).toThrow(RangeError)
  expect(() =>
    buildOrderAcceptance(FIXTURE_DOMAIN, orderMandate, { ...orderAcceptance, taskId: screenMandate.taskId }),
  ).toThrow(RangeError)

  // Item 9: taskId comparison compares bytes so uppercase and lowercase hex of the same taskId agree
  const upperOrderTaskId = ('0x' + orderMandate.taskId.slice(2).toUpperCase())
  const qUpper = buildQuoteEnvelope(FIXTURE_DOMAIN, orderMandate, { ...orderAlpha, taskId: upperOrderTaskId })
  const aUpper = buildOrderAcceptance(FIXTURE_DOMAIN, orderMandate, { ...orderAcceptance, taskId: upperOrderTaskId })
  const actUpper = buildActionRecord(FIXTURE_DOMAIN, orderMandate, { ...orderAction, taskId: upperOrderTaskId })
  expect(qUpper.digest).toBe(order1Bundle.expectedDigests.alpha)
  expect(aUpper.digest).toBe(order1Bundle.expectedDigests.acceptance)
  expect(actUpper.digest).toBe(order1Bundle.expectedDigests.actionRecord)
})

test('freezes CheckedRecord types, recordTypes, expectedRecordKeysByFamily, and refuses undeclared keys or strings in integer fields', () => {
  const mandate = parseRecordMessageFromJson('Mandate', order1Bundle.records.mandate.message)
  const mutableMsg = { ...mandate }
  const mutableDomain = { ...FIXTURE_DOMAIN }
  const checked = buildMandate(mutableDomain, mutableMsg)
  mutableMsg.taskId = zeroHash
  mutableDomain.chainId = 1
  expect(checked.message.taskId).toBe(order1Bundle.records.mandate.message.taskId)
  expect(checked.domain.chainId).toBe(31337)
  expect(() => {
    checked.message.taskId = zeroHash
  }).toThrow(TypeError)
  expect(() => {
    checked.types.Mandate[0].name = 'mutated'
  }).toThrow(TypeError)
  expect(() => {
    checked.types.Mandate.push({ type: 'bytes32', name: 'extra' })
  }).toThrow(TypeError)
  expect(() => {
    recordTypes.Mandate[0].type = 'address'
  }).toThrow(TypeError)
  expect(() => {
    recordTypes.Mandate.push({ type: 'bytes32', name: 'extra' })
  }).toThrow(TypeError)
  expect(() => {
    expectedRecordKeysByFamily[1].push('releaseReceipt2')
  }).toThrow(TypeError)
  expect(() => {
    expectedRecordKeysByFamily[1] = []
  }).toThrow(TypeError)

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

  // Minor 5 (Ruling 7): extra record entry beyond expected set per family
  expect(() =>
    assertBundleRecordKeys(FAMILY_SCREENING, {
      ...screen1Bundle.records,
      releaseReceipt2: screen1Bundle.records.releaseReceipt,
    }),
  ).toThrow(TypeError)
  expect(() =>
    assertBundleRecordKeys(FAMILY_PURCHASING, {
      ...order1Bundle.records,
      releaseReceipt2: order1Bundle.records.releaseReceipt,
    }),
  ).toThrow(TypeError)

  // Old key requestFieldsSalt refused beside quoteFieldsSalt
  expect(() =>
    assertReleaseRequestOpeningKeys({
      ...screen1Bundle.openings.releaseRequest,
      requestFieldsSalt: zeroHash,
    }),
  ).toThrow(TypeError)

  // Minor 8: quoted string in declared integer field refused
  expect(() =>
    parseRecordMessageFromJson('Countersign', {
      ...screen1Bundle.records.countersign.message,
      signedAt: '1800005060',
    }),
  ).toThrow(TypeError)
  expect(() =>
    parseRecordMessageFromJson('Mandate', {
      ...screen1Bundle.records.mandate.message,
      family: '2',
    }),
  ).toThrow(TypeError)
})

test('canonicalizes under RFC 8785, validates decimal amounts, and enforces closed line_items keys (Major 2, Ruling 61)', () => {
  const order1Inputs = readJson('../../fixtures/v2/order-1.test-inputs.json')
  const screen1Inputs = readJson('../../fixtures/v2/screen-1.test-inputs.json')
  const report1Inputs = readJson('../../fixtures/v2/report-1.test-inputs.json')

  expect(canonicalJson([{ '2': 2, '10': { b: 1e-7, a: ['é', -0] } }])).toBe(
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

  expect(lineItemMoneyKeys).toContain('unit_price')
  expect(lineItemNonMoneyKeys).toEqual(['description', 'item', 'quantity'])
  expect(lineItemKeys).toEqual([...lineItemNonMoneyKeys, ...lineItemMoneyKeys])
  for (const badItem of [
    { price_usd: '042.0' },
    { unitPrice: '042.0' },
    { net_price: '40.00' },
    { custom_note: 'x' },
    { description: { net_price: '042.0' } },
  ]) {
    expect(() => canonicalValue('invoice', { ...order1Inputs.invoice, line_items: [badItem] }, 'line_items')).toThrow(
      TypeError,
    )
  }

  // eslint-disable-next-line no-sparse-arrays
  const sparse = [1, , 3]
  expect(() => canonicalJson(sparse)).toThrow(TypeError)
  expect(() => canonicalValue('invoice', { ...order1Inputs.invoice, line_items: sparse }, 'line_items')).toThrow(
    TypeError,
  )
  expect(() => canonicalJson([undefined])).toThrow(TypeError)
  expect(() => canonicalJson(new Date())).toThrow(TypeError)
  expect(() =>
    canonicalValue('invoice', { ...order1Inputs.invoice, line_items: [{ quantity: Infinity }] }, 'line_items'),
  ).toThrow(TypeError)
  expect(() =>
    canonicalValue('invoice', { ...order1Inputs.invoice, line_items: [{ description: '\uD800' }] }, 'line_items'),
  ).toThrow(TypeError)
})

test('split fixture bundles enumerated from fixtures folder hold no field value, fieldValueSalt, draft text, or numeric secrets (Ruling 64, Minor 4)', () => {
  const dirFiles = readdirSync(fixturesDirUrl).sort()
  const bundleFiles = dirFiles.filter(name => name.endsWith('.bundle.json'))
  const inputFiles = dirFiles.filter(name => name.endsWith('.test-inputs.json'))
  expect(bundleFiles.length).toBeGreaterThanOrEqual(3)
  expect(inputFiles.length).toBeGreaterThanOrEqual(3)

  const bundleRaws = bundleFiles.map(name => readFileSync(fixtureUrl(name), 'utf8'))
  const inputsList = inputFiles.map(name => JSON.parse(readFileSync(fixtureUrl(name), 'utf8')))
  assertNoTestInputLeakage(bundleRaws, inputsList)

  for (const raw of bundleRaws) {
    const bundle = JSON.parse(raw)
    expect(Object.hasOwn(bundle, 'invoice')).toBe(false)
    expect(Object.hasOwn(bundle, 'withdrawal')).toBe(false)
    expect(Object.hasOwn(bundle, 'transaction')).toBe(false)
    expect(Object.hasOwn(bundle, 'fieldValueSalts')).toBe(false)
    expect(Object.hasOwn(bundle.openings.result, 'draft')).toBe(false)
  }

  // Canary self-checks: prefixed draft, cross-fixture string leak, and 4+ digit numeric leak
  const draftText = inputsList.find(x => Object.hasOwn(x, 'draft')).draft
  const vendorName = inputsList.find(x => Object.hasOwn(x, 'invoice')).invoice.vendor_name
  expect(() => assertNoTestInputLeakage([`"prefix: ${draftText}"`], inputsList)).toThrow()
  expect(() => assertNoTestInputLeakage([`"leaked: ${vendorName}"`], inputsList)).toThrow()
  expect(() => assertNoTestInputLeakage(['{"tag":"leak9876suffix"}'], [{ count: 9876 }])).toThrow()
})

test('verifies every valid bundle file in fixtures folder in isolation when *.test-inputs.json is absent (Major 3, Ruling 64)', async () => {
  // Tamper samples are verified for expected failure codes in @euthyna/verifier, while T8c above still scans them for secret leakage.
  const bundleFiles = readdirSync(fixturesDirUrl)
    .filter(name => name.endsWith('.bundle.json') && !name.includes('.tamper-'))
    .sort()
  expect(bundleFiles.length).toBeGreaterThanOrEqual(3)
  for (const fileName of bundleFiles) {
    const name = fileName.replace(/.bundle.json$/, '')
    const dir = mkdtempSync(join(tmpdir(), 'euthyna-bundle-only-'))
    try {
      const dest = join(dir, fileName)
      copyFileSync(fixtureUrl(fileName), dest)
      expect(readdirSync(dir)).toEqual([fileName])
      const isolatedBundle = JSON.parse(readFileSync(dest, 'utf8'))
      await verifyBundleWithoutInputs(name, isolatedBundle)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('recomputes record commitments and draft artifact hashes from separate test-inputs files', () => {
  const order1Inputs = readJson('../../fixtures/v2/order-1.test-inputs.json')
  const screen1Inputs = readJson('../../fixtures/v2/screen-1.test-inputs.json')
  const report1Inputs = readJson('../../fixtures/v2/report-1.test-inputs.json')

  expect(
    recordCommitment(
      'invoice',
      order1Bundle.records.mandate.message.taskId,
      order1Inputs.invoice,
      order1Inputs.fieldValueSalts,
    ),
  ).toBe(order1Bundle.records.mandate.message.recordCommitment)
  expect(
    recordCommitment(
      'withdrawal',
      screen1Bundle.records.mandate.message.taskId,
      screen1Inputs.withdrawal,
      screen1Inputs.fieldValueSalts,
    ),
  ).toBe(screen1Bundle.records.mandate.message.recordCommitment)
  expect(
    recordCommitment(
      'transaction',
      report1Bundle.records.mandate.message.taskId,
      report1Inputs.transaction,
      report1Inputs.fieldValueSalts,
    ),
  ).toBe(report1Bundle.records.mandate.message.recordCommitment)
  expect(draftArtifactHash(report1Inputs.draft)).toBe(report1Bundle.records.actionRecord.message.artifactHash)

  expect(
    fieldLeaf(
      'withdrawal',
      screen1Bundle.records.mandate.message.taskId,
      withdrawalFields.length - 1,
      screen1Inputs.fieldValueSalts.internal_risk_note,
      { internal_risk_note: screen1Inputs.withdrawal.internal_risk_note },
    ),
  ).not.toBe(zeroHash)
  expect(
    fieldLeaf(
      'transaction',
      report1Bundle.records.mandate.message.taskId,
      transactionFields.length - 1,
      report1Inputs.fieldValueSalts.internal_risk_note,
      { internal_risk_note: report1Inputs.transaction.internal_risk_note },
    ),
  ).not.toBe(zeroHash)
})

test('substituting a DeliveryAck breaks the ReleaseReceipt link', () => {
  const ack = parseRecordMessageFromJson('DeliveryAck', order1Bundle.records.deliveryAck.message)
  const receipt = parseRecordMessageFromJson('ReleaseReceipt', order1Bundle.records.releaseReceipt.message)
  expect(buildDeliveryAck(order1Bundle.domain, ack).digest).toBe(receipt.deliveryAckHash)
  expect(buildDeliveryAck(order1Bundle.domain, { ...ack, ackedAt: ack.ackedAt + 1n }).digest).not.toBe(
    receipt.deliveryAckHash,
  )
})

test('substituting the losing quote breaks consideredQuotesRoot', () => {
  const mandate = parseRecordMessageFromJson('Mandate', order1Bundle.records.mandate.message)
  const alpha = parseRecordMessageFromJson('QuoteEnvelope', order1Bundle.records.alpha.message)
  const acceptance = parseRecordMessageFromJson('OrderAcceptance', order1Bundle.records.acceptance.message)
  const root = quote =>
    consideredQuotesRoot([
      order1Bundle.expectedDigests.beta,
      buildQuoteEnvelope(order1Bundle.domain, mandate, quote).digest,
    ])
  expect(root(alpha)).toBe(acceptance.consideredQuotesRoot)
  expect(root({ ...alpha, fee: alpha.fee + 1n })).not.toBe(acceptance.consideredQuotesRoot)
})

test.each([
  ['screen-1', screen1Bundle],
  ['report-1', report1Bundle],
])('substituting a Countersign or ActionRecord breaks countersign.actionRecordHash on %s', (_name, bundle) => {
  const mandate = parseRecordMessageFromJson('Mandate', bundle.records.mandate.message)
  const action = parseRecordMessageFromJson('ActionRecord', bundle.records.actionRecord.message)
  const countersign = parseRecordMessageFromJson('Countersign', bundle.records.countersign.message)
  const actionDigest = buildActionRecord(bundle.domain, mandate, action).digest
  expect(countersign.actionRecordHash).toBe(actionDigest)
  expect(buildActionRecord(bundle.domain, mandate, { ...action, completedAt: action.completedAt + 1n }).digest).not.toBe(
    countersign.actionRecordHash,
  )
  expect(buildCountersign(bundle.domain, { ...countersign, actionRecordHash: zeroHash }).digest).not.toBe(
    bundle.expectedDigests.countersign,
  )
})

test('verifies ReleaseReceipt chain and refuses [second, first] or broken chains (Ruling 50, Minor 6)', () => {
  const first = parseRecordMessageFromJson('ReleaseReceipt', screen1Bundle.records.releaseReceipt.message)
  const firstDigest = buildReleaseReceipt(FIXTURE_DOMAIN, first).digest
  const second = {
    ...first,
    parentHash: firstDigest,
    authorizedAt: first.releasedAt + 10n,
    releasedAt: first.releasedAt + 20n,
  }
  const secondDigest = buildReleaseReceipt(FIXTURE_DOMAIN, second).digest
  const requestParent = screen1Bundle.expectedDigests.mandate

  const checked = verifyReceiptChain(FIXTURE_DOMAIN, requestParent, [first, second], secondDigest)
  expect(checked).toHaveLength(2)
  expect(checked[1].digest).toBe(secondDigest)

  expect(() => verifyReceiptChain(FIXTURE_DOMAIN, requestParent, [second, first], secondDigest)).toThrow(RangeError)
  const brokenSecond = { ...second, parentHash: requestParent }
  const brokenSecondDigest = buildReleaseReceipt(FIXTURE_DOMAIN, brokenSecond).digest
  expect(() => verifyReceiptChain(FIXTURE_DOMAIN, requestParent, [first, brokenSecond], brokenSecondDigest)).toThrow(
    RangeError,
  )
  expect(() => verifyReceiptChain(FIXTURE_DOMAIN, requestParent, [first], secondDigest)).toThrow(RangeError)
  expect(() => verifyReceiptChain(FIXTURE_DOMAIN, requestParent, [], secondDigest)).toThrow(RangeError)
})

test('request -> approval -> retry sequence uses real records, asserts links, and enforces requestedAt < approvedAt < authorizedAt strictly (Ruling 59)', () => {
  const mandateMsg = parseRecordMessageFromJson('Mandate', screen1Bundle.records.mandate.message)
  const mandateBuilt = buildMandate(FIXTURE_DOMAIN, mandateMsg)
  const requestedFieldsCommit = commitFieldSet(
    screen1Bundle.openings.releaseRequest.quoteFieldsSalt,
    screen1Bundle.openings.releaseRequest.requestedNames,
  )

  let clock = mandateMsg.issuedAt + 10n
  const request = buildReleaseRequest(FIXTURE_DOMAIN, {
    taskId: mandateMsg.taskId,
    parentHash: mandateBuilt.digest,
    requestedFieldsCommit,
    itemCount: 2,
    requestedAt: clock,
  })

  clock += 1n
  const approval = buildReleaseApproval(FIXTURE_DOMAIN, {
    taskId: mandateMsg.taskId,
    releaseRequestHash: request.digest,
    approvedItems: 2,
    approvedAt: clock,
  })
  expect(approval.message.releaseRequestHash).toBe(request.digest)

  clock += 1n
  const retryAuthorizedAt = clock
  clock += 5n
  const retryAck = buildDeliveryAck(FIXTURE_DOMAIN, {
    taskId: mandateMsg.taskId,
    deliveryId: deliveryId(mandateMsg.taskId, request.digest),
    releaseRequestHash: request.digest,
    releasedFieldsCommit: requestedFieldsCommit,
    recordCommitment: mandateMsg.recordCommitment,
    ackedAt: clock,
  })
  expect(retryAck.message.releaseRequestHash).toBe(request.digest)

  clock += 5n
  const retryReceipt = buildReleaseReceipt(FIXTURE_DOMAIN, {
    taskId: mandateMsg.taskId,
    parentHash: mandateBuilt.digest,
    releaseRequestHash: request.digest,
    deliveryId: retryAck.message.deliveryId,
    deliveryAckHash: retryAck.digest,
    releasedFieldsCommit: requestedFieldsCommit,
    approvalHash: approval.digest,
    authorizedAt: retryAuthorizedAt,
    releasedAt: clock,
  })
  expect(retryReceipt.message.approvalHash).toBe(approval.digest)
  expect(retryReceipt.message.releaseRequestHash).toBe(request.digest)
  expect(retryReceipt.message.deliveryAckHash).toBe(retryAck.digest)
  expect(request.message.requestedAt < approval.message.approvedAt).toBe(true)
  expect(approval.message.approvedAt < retryReceipt.message.authorizedAt).toBe(true)

  const baseTimes = {
    issuedAt: mandateMsg.issuedAt,
    requestedAt: request.message.requestedAt,
    approvedAt: approval.message.approvedAt,
    authorizedAt: retryReceipt.message.authorizedAt,
    ackedAt: retryAck.message.ackedAt,
    releasedAt: retryReceipt.message.releasedAt,
    completedAt: clock + 5n,
    signedAt: clock + 10n,
    expiry: mandateMsg.expiry,
  }
  expect(validateTimestamps(baseTimes)).toBeNull()
  expect(validateTimestamps({ ...baseTimes, approvedAt: request.message.requestedAt })).toEqual([
    'requestedAt',
    'approvedAt',
  ])
  expect(validateTimestamps({ ...baseTimes, approvedAt: retryReceipt.message.authorizedAt })).toEqual([
    'approvedAt',
    'authorizedAt',
  ])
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

test('verifies pinned signed digest vectors for ReleaseApproval and ReleaseRefusal (Minor 9)', async () => {
  const approvalVec = agreement.auxiliaryVectors.releaseApproval
  const refusalVec = agreement.auxiliaryVectors.releaseRefusal

  const builtApproval = buildReleaseApproval(
    FIXTURE_DOMAIN,
    parseRecordMessageFromJson('ReleaseApproval', approvalVec.message),
  )
  expect(builtApproval.message.approvedItems).toBe(70000)
  expect(builtApproval.digest).toBe(approvalVec.expectedDigest)
  expect(await recoverAddress({ hash: builtApproval.digest, signature: approvalVec.signature })).toBe(approvalVec.signer)

  const builtRefusal = buildReleaseRefusal(
    FIXTURE_DOMAIN,
    parseRecordMessageFromJson('ReleaseRefusal', refusalVec.message),
  )
  expect(builtRefusal.message.refusedAt).toBe(5000000000n)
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
