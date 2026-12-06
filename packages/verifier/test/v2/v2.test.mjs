import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'
import { keccak256, stringToHex, zeroAddress, zeroHash } from 'viem'
import { mnemonicToAccount } from 'viem/accounts'
import {
  buildActionRecord,
  buildCountersign,
  buildDeliveryAck,
  buildMandate,
  buildReleaseApproval,
  buildReleaseReceipt,
  buildReleaseRequest,
  commitFieldSet,
  deliveryId,
  evidenceBundleHash,
  humanRoleHash,
  outcomeCommit,
  parseRecordMessageFromJson,
  recordTypes,
  registerEntryHash,
} from '../../../shared/dist/v2/index.js'
import {
  assertSingleTrustRoot,
  parseBundleV2,
  parseManifestChoice,
  statusLines,
  verify,
} from '../../dist/src/index.js'

const MNEMONIC = 'test test test test test test test test test test test junk'
const account = addressIndex => mnemonicToAccount(MNEMONIC, { addressIndex })

const readUtf8 = relPath => readFileSync(new URL(relPath, import.meta.url), 'utf8')
const readJson = relPath => JSON.parse(readUtf8(relPath))

const v1ManifestPath = resolve(new URL('../../../../apps/web/test/fixtures/anvil/manifest.json', import.meta.url).pathname)
const v2ManifestPath = resolve(new URL('../fixtures/v2/manifest-v2.json', import.meta.url).pathname)
const manifestV1Raw = readFileSync(v1ManifestPath, 'utf8')
const manifestV2Raw = readFileSync(v2ManifestPath, 'utf8')
const manifestV1 = JSON.parse(manifestV1Raw)
const manifestV2 = JSON.parse(manifestV2Raw)

const fixturePaths = {
  manifestV1: v1ManifestPath,
  manifestV2: v2ManifestPath,
  'order-1': resolve(new URL('../../../shared/fixtures/v2/order-1.bundle.json', import.meta.url).pathname),
  'screen-1': resolve(new URL('../../../shared/fixtures/v2/screen-1.bundle.json', import.meta.url).pathname),
  'report-1': resolve(new URL('../../../shared/fixtures/v2/report-1.bundle.json', import.meta.url).pathname),
}

const order1Bundle = () => readJson('../../../shared/fixtures/v2/order-1.bundle.json')
const screen1Bundle = () => readJson('../../../shared/fixtures/v2/screen-1.bundle.json')
const report1Bundle = () => readJson('../../../shared/fixtures/v2/report-1.bundle.json')
const legacyBundle = () => {
  const { domain, records, openings, decisionRationale } = readJson('../../../shared/fixtures/order-fixture.json')
  return { domain, records, openings, decisionRationale }
}

function codes(stage) {
  return stage.failures.map(f => `${f.code} ${f.subject}`)
}

function runVerifyctl(manifestPath, bundlePath) {
  const binPath = resolve(new URL('../../bin/verifyctl.js', import.meta.url).pathname)
  const run = spawnSync(
    process.execPath,
    [binPath, 'verify', '--manifest', manifestPath, '--bundle', bundlePath, '--offline'],
    { encoding: 'utf8' },
  )
  return { status: run.status, output: JSON.parse(run.stdout), stderr: run.stderr }
}

async function signV2(signerIdx, domain, primaryType, message) {
  return account(signerIdx).signTypedData({
    domain,
    types: { [primaryType]: recordTypes[primaryType] },
    primaryType,
    message,
  })
}

function toJsonMsg(msg) {
  return JSON.parse(JSON.stringify(msg, (_, v) => (typeof v === 'bigint' ? Number(v) : v)))
}

function makeHighSSignature(validSig) {
  const secp256k1N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
  const r = validSig.slice(2, 66)
  const s = BigInt('0x' + validSig.slice(66, 130))
  const v = validSig.slice(130, 132).toLowerCase() === '1b' ? '1c' : '1b'
  const highS = (secp256k1N - s).toString(16).padStart(64, '0')
  return '0x' + r + highS + v
}

test('single trust root holds against existing anvil v1 manifest (no duplicate v1 manifest) and catches drift (Ruling 65, Item 17)', () => {
  expect(existsSync(resolve(new URL('../fixtures/v2/manifest-v1.json', import.meta.url).pathname))).toBe(false)
  const parsedV1 = parseManifestChoice(manifestV1Raw)
  const parsedV2 = parseManifestChoice(manifestV2Raw)
  expect(parsedV1.kind).toBe('v1')
  expect(parsedV2.kind).toBe('v2')
  expect(parsedV1.manifest.mockUSDC).not.toBe(parsedV1.manifest.settlementVault)
  expect(parsedV2.manifest.chainId).toBe(31337)
  expect(parsedV2.manifest.evidenceVault).toBe('0x5FbDB2315678afecb367f032d93F642f64180aa3')

  assertSingleTrustRoot(parsedV1.manifest, parsedV2.manifest)
  expect(() =>
    assertSingleTrustRoot(parsedV1.manifest, { ...parsedV2.manifest, institutionAuthority: account(9).address }),
  ).toThrow(/Trust root mismatch/)
  expect(() =>
    assertSingleTrustRoot(parsedV1.manifest, { ...parsedV2.manifest, releaseAuthority: account(9).address }),
  ).toThrow(/Trust root mismatch/)
})

test('verifier uses shared checked builders with no private hashRecord copy (Ruling 60) and cli.ts is unmodified (Item 20)', () => {
  const localSrc = readUtf8('../../src/v2/local.ts')
  expect(localSrc).not.toMatch(/function\s+hashRecord\b/)
  expect(localSrc).not.toMatch(/hashTypedData\b/)
  expect(localSrc).toContain('verifyReceiptChain')
  expect(localSrc).toContain('buildActionRecord')

  const cliActual = readUtf8('../../src/cli.ts')
  const gitBase = spawnSync('git', ['show', 'e-02c-record-layer:packages/verifier/src/cli.ts'], {
    cwd: resolve(new URL('../..', import.meta.url).pathname),
    encoding: 'utf8',
  })
  expect(gitBase.status).toBe(0)
  expect(cliActual).toBe(gitBase.stdout)
})

test('unmodified verifyctl passes order-1 (v1 manifest), screen-1 (v2 manifest), and report-1 (v2 manifest) offline with exact signature counts and exit status, and rejects wrong manifest at Stage 1', () => {
  const passCases = [
    ['order-1', fixturePaths.manifestV1, fixturePaths['order-1'], '8 of 8'],
    ['screen-1', fixturePaths.manifestV2, fixturePaths['screen-1'], '6 of 6'],
    ['report-1', fixturePaths.manifestV2, fixturePaths['report-1'], '6 of 6'],
  ]
  for (const [, mPath, bPath, sigText] of passCases) {
    const { output, status } = runVerifyctl(mPath, bPath)
    expect(status).toBe(1)
    expect(output.stage1).toEqual({ status: 'PASS', failures: [] })
    expect(output.stage2).toEqual({ status: 'PASS', failures: [] })
    expect(output.stage3.status).toBe('UNCONFIRMED')
    expect(output.statusLines).toContain(
      `Stages 1 and 2: signatures (${sigText}), record links and application-time order: VERIFIED LOCALLY`,
    )
  }

  const wrongCases = [
    [fixturePaths.manifestV2, fixturePaths['order-1']],
    [fixturePaths.manifestV1, fixturePaths['screen-1']],
    [fixturePaths.manifestV1, fixturePaths['report-1']],
  ]
  for (const [mPath, bPath] of wrongCases) {
    const { output, status } = runVerifyctl(mPath, bPath)
    expect(status).toBe(1)
    expect(output.stage1.status).toBe('FAIL')
    expect(codes(output.stage1)).toContain('WRONG_MANIFEST manifest')
  }
})

test('verifies each fixture bundle via verifyctl in an isolated temp dir without *.test-inputs.json (Ruling 64)', () => {
  for (const [name, mPath] of [
    ['order-1', fixturePaths.manifestV1],
    ['screen-1', fixturePaths.manifestV2],
    ['report-1', fixturePaths.manifestV2],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'euthyna-verifier-iso-'))
    try {
      const mDest = join(dir, 'manifest.json')
      const bDest = join(dir, `${name}.bundle.json`)
      copyFileSync(mPath, mDest)
      copyFileSync(fixturePaths[name], bDest)
      expect(readdirSync(dir).sort()).toEqual([`${name}.bundle.json`, 'manifest.json'].sort())
      const { output, status } = runVerifyctl(mDest, bDest)
      expect(status).toBe(1)
      expect(output.stage1.status).toBe('PASS')
      expect(output.stage2.status).toBe('PASS')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('Stage 1 validates domain name/version/chainId, legacy bundle vs v2 manifest, signers, correctly sized high-s signatures, agentRoles, and agentOfficers', async () => {
  const bWrongDomainName = screen1Bundle()
  bWrongDomainName.domain.name = 'OtherVault'
  const rDomainName = await verify(manifestV2, bWrongDomainName, { mode: 'offline' })
  expect(rDomainName.stage1.status).toBe('FAIL')
  expect(codes(rDomainName.stage1)).toContain('WRONG_DOMAIN domain')

  const bWrongDomainVersion = screen1Bundle()
  bWrongDomainVersion.domain.version = '2'
  const rDomainVer = await verify(manifestV2, bWrongDomainVersion, { mode: 'offline' })
  expect(rDomainVer.stage1.status).toBe('FAIL')
  expect(codes(rDomainVer.stage1)).toContain('WRONG_DOMAIN domain')

  const bWrongDomainChain = screen1Bundle()
  bWrongDomainChain.domain.chainId = 1
  const rDomainChain = await verify(manifestV2, bWrongDomainChain, { mode: 'offline' })
  expect(codes(rDomainChain.stage1)).toContain('WRONG_DOMAIN domain')

  // Legacy v1 bundle paired with v2 manifest fails Stage 1 cleanly without parser error (Item 19)
  const rLegacyWrongManifest = await verify(manifestV2Raw, JSON.stringify(legacyBundle()), { mode: 'offline' })
  expect(rLegacyWrongManifest.stage1.status).toBe('FAIL')
  expect(codes(rLegacyWrongManifest.stage1)).toContain('WRONG_MANIFEST manifest')

  const bWrongRole = screen1Bundle()
  bWrongRole.openings.roleName = 'external_auditor'
  const rRole = await verify(manifestV2, bWrongRole, { mode: 'offline' })
  expect(codes(rRole.stage1)).toContain('UNTRUSTED_AUTHORITY mandate.agentRoles')
  expect(codes(rRole.stage1)).toContain('UNTRUSTED_AUTHORITY mandate.humanRoleHash')

  const bWrongOfficer = screen1Bundle()
  const csMsg = parseRecordMessageFromJson('Countersign', bWrongOfficer.records.countersign.message)
  bWrongOfficer.records.countersign.signature = await signV2(8, bWrongOfficer.domain, 'Countersign', csMsg)
  const rOfficer = await verify(manifestV2, bWrongOfficer, { mode: 'offline' })
  expect(codes(rOfficer.stage1)).toContain('UNTRUSTED_AUTHORITY countersign')

  const bBadAck = screen1Bundle()
  bBadAck.records.deliveryAck.signature = bBadAck.records.countersign.signature
  const rAck = await verify(manifestV2, bBadAck, { mode: 'offline' })
  expect(codes(rAck.stage1)).toContain('UNTRUSTED_AUTHORITY deliveryAck')

  // Correctly sized 65-byte (132 hex chars) high-s signature rejected at Stage 1 (Item 20)
  const bHighS = screen1Bundle()
  const highSSig = makeHighSSignature(bHighS.records.releaseRequest.signature)
  expect(highSSig).toHaveLength(132)
  bHighS.records.releaseRequest.signature = highSSig
  const rHighS = await verify(manifestV2, bHighS, { mode: 'offline' })
  expect(codes(rHighS.stage1)).toContain('BAD_SIGNATURE releaseRequest')

  const bOrderWrongAgent = order1Bundle()
  bOrderWrongAgent.records.mandate.signature = bOrderWrongAgent.records.beta.signature
  const rOrderSig = await verify(manifestV1, bOrderWrongAgent, { mode: 'offline' })
  expect(codes(rOrderSig.stage1)).toContain('UNTRUSTED_AUTHORITY mandate')
})

test('Stage 2 enforces required openings, signed-message checks even without openings, whole permitted field set, family-schema binding, and both countersignRequired directions', async () => {
  // Missing required quote opening in Family A fails Stage 2 OPENING_MISMATCH, AND signed-message fee mismatch still runs (Item 12)
  const bMissingOpeningA = order1Bundle()
  delete bMissingOpeningA.openings.beta
  bMissingOpeningA.records.acceptance.message.agreedFee = bMissingOpeningA.records.acceptance.message.agreedFee + 1
  const rMissA = await verify(manifestV1, bMissingOpeningA, { mode: 'offline' })
  expect(codes(rMissA.stage2)).toContain('OPENING_MISMATCH openings.beta')
  expect(codes(rMissA.stage2)).toContain('FEE_MISMATCH acceptance.agreedFee')
  expect(codes(rMissA.stage2)).toContain('FEE_MISMATCH actionRecord.invoicedFee')

  // Missing request opening or register opening fails Stage 2
  const bMissingReqOpening = screen1Bundle()
  delete bMissingReqOpening.openings.releaseRequest
  expect(codes((await verify(manifestV2, bMissingReqOpening, { mode: 'offline' })).stage2)).toContain(
    'OPENING_MISMATCH openings.releaseRequest',
  )
  const bMissingRegOpening = screen1Bundle()
  delete bMissingRegOpening.openings.registerEntry
  expect(codes((await verify(manifestV2, bMissingRegOpening, { mode: 'offline' })).stage2)).toContain(
    'OPENING_MISMATCH openings.registerEntry',
  )

  // Schema bound to family (Item 13)
  const bWrongSchema = screen1Bundle()
  bWrongSchema.schema = 'transaction'
  expect(() => parseBundleV2(bWrongSchema)).toThrow(/schema/)

  // Partial subset of permitted field set refused (Item 13)
  const bPartialFields = screen1Bundle()
  bPartialFields.openings.releaseRequest.requestedNames = ['account_id', 'withdrawal_amount']
  expect(codes((await verify(manifestV2, bPartialFields, { mode: 'offline' })).stage2)).toContain(
    'OPENING_MISMATCH openings.releaseRequest.requestedNames',
  )

  // Family 0 refused (Ruling 36)
  const bFam0 = screen1Bundle()
  bFam0.records.mandate.message.family = 0
  const rFam0 = await verify(manifestV2, bFam0, { mode: 'offline' })
  expect(rFam0.stage1.status).toBe('FAIL')
  expect(rFam0.stage2.status).toBe('FAIL')
  expect(codes(rFam0.stage2)).toContain('BAD_FAMILY mandate.family')

  // Non-zero fees/recipient in B/C refused (Ruling 52)
  const bFee = screen1Bundle()
  bFee.records.mandate.message.maxFee = 1
  expect(codes((await verify(manifestV2, bFee, { mode: 'offline' })).stage2)).toContain('FEE_MISMATCH mandate.maxFee')

  const bRecip = report1Bundle()
  bRecip.records.actionRecord.message.invoicedFee = 5
  bRecip.records.actionRecord.message.payoutRecipient = account(6).address
  const rRecip = await verify(manifestV2, bRecip, { mode: 'offline' })
  expect(codes(rRecip.stage2)).toContain('FEE_MISMATCH actionRecord.invoicedFee')
  expect(codes(rRecip.stage2)).toContain('RECIPIENT_MISMATCH actionRecord.payoutRecipient')

  // Artifact hash checks
  const bArtB = screen1Bundle()
  bArtB.records.actionRecord.message.artifactHash = bArtB.records.mandate.message.taskId
  expect(codes((await verify(manifestV2, bArtB, { mode: 'offline' })).stage2)).toContain(
    'BAD_ARTIFACT_HASH actionRecord.artifactHash',
  )
  const bArtC = report1Bundle()
  bArtC.records.actionRecord.message.artifactHash = zeroHash
  expect(codes((await verify(manifestV2, bArtC, { mode: 'offline' })).stage2)).toContain(
    'BAD_ARTIFACT_HASH actionRecord.artifactHash',
  )

  // Countersign direction 1: countersignRequired=true missing Countersign -> FAIL MISSING_COUNTERSIGN (Item 16)
  const bMissingCs = screen1Bundle()
  delete bMissingCs.records.countersign
  expect(codes((await verify(manifestV2, bMissingCs, { mode: 'offline' })).stage2)).toContain(
    'MISSING_COUNTERSIGN countersign',
  )

  const bZeroReg = screen1Bundle()
  bZeroReg.records.countersign.message.registerEntryHash = zeroHash
  expect(codes((await verify(manifestV2, bZeroReg, { mode: 'offline' })).stage2)).toContain(
    'OPENING_MISMATCH countersign.registerEntryHash',
  )

  // Countersign direction 2: signed Mandate with countersignRequired=false and no Countersign -> Stage 1 & 2 PASS (Item 16)
  const baseNoCs = screen1Bundle()
  const dom = baseNoCs.domain
  const noCsMandateMsg = {
    ...parseRecordMessageFromJson('Mandate', baseNoCs.records.mandate.message),
    countersignRequired: false,
  }
  const noCsMandateBuilt = buildMandate(dom, noCsMandateMsg)
  const noCsReqMsg = {
    ...parseRecordMessageFromJson('ReleaseRequest', baseNoCs.records.releaseRequest.message),
    parentHash: noCsMandateBuilt.digest,
  }
  const noCsReqBuilt = buildReleaseRequest(dom, noCsReqMsg)
  const noCsAckMsg = {
    ...parseRecordMessageFromJson('DeliveryAck', baseNoCs.records.deliveryAck.message),
    deliveryId: deliveryId(noCsMandateMsg.taskId, noCsReqBuilt.digest),
    releaseRequestHash: noCsReqBuilt.digest,
  }
  const noCsAckBuilt = buildDeliveryAck(dom, noCsAckMsg)
  const noCsRecMsg = {
    ...parseRecordMessageFromJson('ReleaseReceipt', baseNoCs.records.releaseReceipt.message),
    parentHash: noCsMandateBuilt.digest,
    releaseRequestHash: noCsReqBuilt.digest,
    deliveryId: noCsAckMsg.deliveryId,
    deliveryAckHash: noCsAckBuilt.digest,
  }
  const noCsRecBuilt = buildReleaseReceipt(dom, noCsRecMsg)
  const noCsActionMsg = {
    ...parseRecordMessageFromJson('ActionRecord', baseNoCs.records.actionRecord.message),
    releaseReceiptHash: noCsRecBuilt.digest,
  }
  const noCsActionBuilt = buildActionRecord(dom, noCsMandateMsg, noCsActionMsg)
  const noCsBundle = {
    ...baseNoCs,
    openings: {
      roleName: baseNoCs.openings.roleName,
      mandate: baseNoCs.openings.mandate,
      releaseRequest: baseNoCs.openings.releaseRequest,
      result: baseNoCs.openings.result,
    },
    records: {
      mandate: { message: toJsonMsg(noCsMandateMsg), signature: await signV2(0, dom, 'Mandate', noCsMandateMsg) },
      releaseRequest: { message: toJsonMsg(noCsReqMsg), signature: await signV2(2, dom, 'ReleaseRequest', noCsReqMsg) },
      deliveryAck: { message: toJsonMsg(noCsAckMsg), signature: await signV2(2, dom, 'DeliveryAck', noCsAckMsg) },
      releaseReceipt: { message: toJsonMsg(noCsRecMsg), signature: await signV2(1, dom, 'ReleaseReceipt', noCsRecMsg) },
      actionRecord: { message: toJsonMsg(noCsActionMsg), signature: await signV2(2, dom, 'ActionRecord', noCsActionMsg) },
    },
    expectedDigests: {
      evidenceBundleHash: evidenceBundleHash(
        noCsMandateMsg.taskId,
        noCsMandateBuilt.digest,
        zeroHash,
        zeroHash,
        noCsRecBuilt.digest,
        noCsActionBuilt.digest,
        zeroHash,
      ),
    },
  }
  const rNoCs = await verify(manifestV2, noCsBundle, { mode: 'offline' })
  expect(rNoCs.stage1).toEqual({ status: 'PASS', failures: [] })
  expect(rNoCs.stage2).toEqual({ status: 'PASS', failures: [] })
  expect(statusLines(rNoCs)).toContain(
    'Stages 1 and 2: signatures (5 of 5), record links and application-time order: VERIFIED LOCALLY',
  )

  // Verdicts & field not allowed
  const bBadVerdictB = screen1Bundle()
  bBadVerdictB.openings.result.verdictCode = 1
  expect(codes((await verify(manifestV2, bBadVerdictB, { mode: 'offline' })).stage2)).toContain(
    'BAD_VERDICT openings.result.verdictCode',
  )
  const bBadVerdictC = report1Bundle()
  bBadVerdictC.openings.result.verdictCode = 3
  expect(codes((await verify(manifestV2, bBadVerdictC, { mode: 'offline' })).stage2)).toContain(
    'BAD_VERDICT openings.result.verdictCode',
  )
  const bBadField = screen1Bundle()
  bBadField.openings.releaseRequest.requestedNames = ['account_id', 'internal_risk_note']
  expect(codes((await verify(manifestV2, bBadField, { mode: 'offline' })).stage2)).toContain(
    'FIELD_NOT_ALLOWED openings.releaseRequest.requestedNames',
  )
})

test('Stage 1 & 2 validate two real deliveries (distinct deliveryIds, acks, recordCommitments), per-receipt approval/hashes/timestamps, and tail equality', async () => {
  const bOverLimit = screen1Bundle()
  bOverLimit.records.releaseRequest.message.itemCount = 2
  expect(codes((await verify(manifestV2, bOverLimit, { mode: 'offline' })).stage2)).toContain(
    'LIMIT_EXCEEDED releaseRequest.itemCount',
  )

  const base = screen1Bundle()
  const domain = base.domain
  const mandateMsg = parseRecordMessageFromJson('Mandate', base.records.mandate.message)
  const mandateBuilt = buildMandate(domain, mandateMsg)

  const reqMsg = {
    ...parseRecordMessageFromJson('ReleaseRequest', base.records.releaseRequest.message),
    itemCount: 2,
    requestedAt: 1800005010n,
  }
  const reqBuilt = buildReleaseRequest(domain, reqMsg)

  const approvalMsg = {
    taskId: mandateMsg.taskId,
    releaseRequestHash: reqBuilt.digest,
    approvedItems: 2,
    approvedAt: 1800005015n,
  }
  const approvalBuilt = buildReleaseApproval(domain, approvalMsg)

  const ack0Msg = {
    taskId: mandateMsg.taskId,
    deliveryId: deliveryId(mandateMsg.taskId, reqBuilt.digest),
    releaseRequestHash: reqBuilt.digest,
    releasedFieldsCommit: reqMsg.requestedFieldsCommit,
    recordCommitment: mandateMsg.recordCommitment,
    ackedAt: 1800005030n,
  }
  const ack0Built = buildDeliveryAck(domain, ack0Msg)

  const ack1Msg = {
    taskId: mandateMsg.taskId,
    deliveryId: keccak256(stringToHex('delivery-account-2')),
    releaseRequestHash: reqBuilt.digest,
    releasedFieldsCommit: reqMsg.requestedFieldsCommit,
    recordCommitment: keccak256(stringToHex('withdrawal-account-2')),
    ackedAt: 1800005038n,
  }
  const ack1Built = buildDeliveryAck(domain, ack1Msg)

  const receipt0Msg = {
    taskId: mandateMsg.taskId,
    parentHash: mandateBuilt.digest,
    releaseRequestHash: reqBuilt.digest,
    deliveryId: ack0Msg.deliveryId,
    deliveryAckHash: ack0Built.digest,
    releasedFieldsCommit: reqMsg.requestedFieldsCommit,
    approvalHash: approvalBuilt.digest,
    authorizedAt: 1800005020n,
    releasedAt: 1800005035n,
  }
  const receipt0Built = buildReleaseReceipt(domain, receipt0Msg)

  const receipt1Msg = {
    taskId: mandateMsg.taskId,
    parentHash: receipt0Built.digest,
    releaseRequestHash: reqBuilt.digest,
    deliveryId: ack1Msg.deliveryId,
    deliveryAckHash: ack1Built.digest,
    releasedFieldsCommit: reqMsg.requestedFieldsCommit,
    approvalHash: approvalBuilt.digest,
    authorizedAt: 1800005036n,
    releasedAt: 1800005040n,
  }
  const receipt1Built = buildReleaseReceipt(domain, receipt1Msg)

  const actionMsg = {
    ...parseRecordMessageFromJson('ActionRecord', base.records.actionRecord.message),
    releaseReceiptHash: receipt1Built.digest,
    completedAt: 1800005050n,
  }
  const actionBuilt = buildActionRecord(domain, mandateMsg, actionMsg)

  const countersignMsg = {
    ...parseRecordMessageFromJson('Countersign', base.records.countersign.message),
    actionRecordHash: actionBuilt.digest,
    signedAt: 1800005060n,
  }
  const countersignBuilt = buildCountersign(domain, countersignMsg)

  const expectedBundleHash = evidenceBundleHash(
    mandateMsg.taskId,
    mandateBuilt.digest,
    zeroHash,
    zeroHash,
    receipt1Built.digest,
    actionBuilt.digest,
    countersignBuilt.digest,
  )

  const ack0Env = { message: toJsonMsg(ack0Msg), signature: await signV2(2, domain, 'DeliveryAck', ack0Msg) }
  const ack1Env = { message: toJsonMsg(ack1Msg), signature: await signV2(2, domain, 'DeliveryAck', ack1Msg) }
  const rec0Env = { message: toJsonMsg(receipt0Msg), signature: await signV2(1, domain, 'ReleaseReceipt', receipt0Msg) }
  const rec1Env = { message: toJsonMsg(receipt1Msg), signature: await signV2(1, domain, 'ReleaseReceipt', receipt1Msg) }

  const validMulti = {
    ...base,
    records: {
      mandate: base.records.mandate,
      releaseRequest: { message: toJsonMsg(reqMsg), signature: await signV2(2, domain, 'ReleaseRequest', reqMsg) },
      deliveryAck: structuredClone(ack1Env),
      deliveryAcks: [ack0Env, ack1Env],
      releaseReceipt: structuredClone(rec1Env),
      releaseReceipts: [rec0Env, rec1Env],
      releaseApproval: { message: toJsonMsg(approvalMsg), signature: await signV2(7, domain, 'ReleaseApproval', approvalMsg) },
      actionRecord: { message: toJsonMsg(actionMsg), signature: await signV2(2, domain, 'ActionRecord', actionMsg) },
      countersign: { message: toJsonMsg(countersignMsg), signature: await signV2(7, domain, 'Countersign', countersignMsg) },
    },
    expectedDigests: { evidenceBundleHash: expectedBundleHash },
  }

  const rPass = await verify(manifestV2, validMulti, { mode: 'offline' })
  expect(rPass.stage1).toEqual({ status: 'PASS', failures: [] })
  expect(rPass.stage2).toEqual({ status: 'PASS', failures: [] })
  expect(rPass.signatureCount).toEqual({ verified: 11, total: 11 })

  // Separate releaseReceipt bad signature caught at Stage 1 AND tail mismatch caught at Stage 2 (Item 11)
  const bBadSeparateReceiptSig = structuredClone(validMulti)
  bBadSeparateReceiptSig.records.releaseReceipt.signature = bBadSeparateReceiptSig.records.countersign.signature
  const rSepSig = await verify(manifestV2, bBadSeparateReceiptSig, { mode: 'offline' })
  expect(codes(rSepSig.stage1)).toContain('UNTRUSTED_AUTHORITY releaseReceipt')
  expect(codes(rSepSig.stage2)).toContain('LINK_MISMATCH releaseReceipts.last')

  // First receipt missing approvalHash fails Stage 2 (Item 14)
  const bRec0NoApproval = structuredClone(validMulti)
  bRec0NoApproval.records.releaseReceipts[0].message.approvalHash = zeroHash
  expect(codes((await verify(manifestV2, bRec0NoApproval, { mode: 'offline' })).stage2)).toContain(
    'LINK_MISMATCH receipt[0].approvalHash',
  )

  // First receipt wrong releaseRequestHash fails Stage 2 (Item 14)
  const bRec0BadReq = structuredClone(validMulti)
  bRec0BadReq.records.releaseReceipts[0].message.releaseRequestHash = zeroHash
  expect(codes((await verify(manifestV2, bRec0BadReq, { mode: 'offline' })).stage2)).toContain(
    'LINK_MISMATCH receipt[0].releaseRequestHash',
  )

  // First receipt released before ack0 fails per-receipt time bounds (Item 15)
  const bRec0BeforeAck = structuredClone(validMulti)
  bRec0BeforeAck.records.releaseReceipts[0].message.releasedAt = ack0Msg.ackedAt - 1n ? Number(ack0Msg.ackedAt) - 1 : 0
  expect(codes((await verify(manifestV2, bRec0BeforeAck, { mode: 'offline' })).stage2)).toContain(
    'TIME_ORDER ackedAt <= releasedAt',
  )

  // Non-strict approvedAt == requestedAt or authorizedAt fails Stage 2 TIME_ORDER
  const bEqReq = structuredClone(validMulti)
  bEqReq.records.releaseApproval.message.approvedAt = bEqReq.records.releaseRequest.message.requestedAt
  expect(codes((await verify(manifestV2, bEqReq, { mode: 'offline' })).stage2)).toContain(
    'TIME_ORDER requestedAt < approvedAt',
  )
  const bEqAuth = structuredClone(validMulti)
  bEqAuth.records.releaseApproval.message.approvedAt = bEqAuth.records.releaseReceipts[0].message.authorizedAt
  expect(codes((await verify(manifestV2, bEqAuth, { mode: 'offline' })).stage2)).toContain(
    'TIME_ORDER approvedAt < authorizedAt',
  )

  // Reversed multi-receipt order [second, first] fails Stage 2
  const bReversed = structuredClone(validMulti)
  bReversed.records.releaseReceipts = [bReversed.records.releaseReceipts[1], bReversed.records.releaseReceipts[0]]
  expect(codes((await verify(manifestV2, bReversed, { mode: 'offline' })).stage2)).toContain(
    'LINK_MISMATCH releaseReceipt.chain',
  )
})

test('parser and verifier refuse strings in integer fields, secret leakage, extra record keys, requestFieldsSalt, and invalid ReleaseRefusal reasonCode (Item 20)', async () => {
  const withQuotedInt = screen1Bundle()
  withQuotedInt.records.countersign.message.signedAt = '1800005060'
  expect(() => parseBundleV2(JSON.stringify(withQuotedInt))).toThrow(/string in integer field/)

  const withExtraRecord = screen1Bundle()
  withExtraRecord.records.releaseReceipt2 = withExtraRecord.records.releaseReceipt
  expect(() => parseBundleV2(withExtraRecord)).toThrow(/unknown key/)

  const withOldSaltKey = screen1Bundle()
  withOldSaltKey.openings.releaseRequest.requestFieldsSalt = zeroHash
  expect(() => parseBundleV2(withOldSaltKey)).toThrow(/unknown key/)

  const withLeakedSecret = screen1Bundle()
  withLeakedSecret.withdrawal = { account_id: 'secret' }
  expect(() => parseBundleV2(withLeakedSecret)).toThrow(/unknown key/)

  const badRefusal = screen1Bundle()
  badRefusal.records.releaseRefusal = {
    message: {
      taskId: badRefusal.records.mandate.message.taskId,
      releaseRequestHash: badRefusal.expectedDigests.releaseRequest,
      reasonCode: 0,
      refusedAt: 5000000000,
    },
    signature: badRefusal.records.releaseReceipt.signature,
  }
  const rRefusal = await verify(manifestV2, badRefusal, { mode: 'offline' })
  expect(rRefusal.stage2.status).toBe('FAIL')
  expect(codes(rRefusal.stage2)).toContain('BAD_REASON_CODE releaseRefusal.reasonCode')
})
