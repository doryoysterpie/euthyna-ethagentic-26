import { formatUnits, getAddress, recoverAddress, type Address, type Hex, zeroAddress, zeroHash } from 'viem'
import {
  assertBundleRecordKeys,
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
  canonicalSortedUniqueJson,
  commitFieldSet,
  consideredQuotesRoot,
  deliveryId,
  DRAFT_WRITTEN,
  evidenceBundleHash,
  FAMILY_PURCHASING,
  FAMILY_REPORTING,
  FAMILY_SCREENING,
  HOLD_WITHDRAWAL,
  humanRoleHash,
  isValidFamily,
  isValidRefusalReasonCode,
  isValidVerdictCode,
  MATCH,
  MISMATCH,
  outcomeCommit,
  type RecordDomain,
  registerEntryHash,
  RELEASE_WITHDRAWAL,
  type ReleaseReceipt,
  requiredTimestampPairs,
  type TaskTimestamps,
  verifyReceiptChain,
} from '../../.build/shared/v2/index.js'
import type { Manifest } from '../input.js'
import { checked, type Code, type Failure, type Report, type Stage } from '../report.js'
import type { BundleV2, ManifestV2, ParsedManifestChoice } from './input.js'

const sameAddress = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()

const sameHash = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()

const familyCodeToLetter: Record<number, 'A' | 'B' | 'C'> = {
  [FAMILY_PURCHASING]: 'A',
  [FAMILY_SCREENING]: 'B',
  [FAMILY_REPORTING]: 'C',
}

const familyToSchema: Record<number, string> = {
  [FAMILY_PURCHASING]: 'invoice',
  [FAMILY_SCREENING]: 'withdrawal',
  [FAMILY_REPORTING]: 'transaction',
}

const verdictsByFamily: Readonly<Record<number, readonly number[]>> = {
  [FAMILY_PURCHASING]: [MATCH, MISMATCH],
  [FAMILY_SCREENING]: [RELEASE_WITHDRAWAL, HOLD_WITHDRAWAL],
  [FAMILY_REPORTING]: [DRAFT_WRITTEN],
}

export function assertSingleTrustRoot(v1: Manifest, v2: ManifestV2): void {
  if (!sameAddress(v2.institutionAuthority, v1.bankAuthority)) {
    throw Error(`Trust root mismatch: v2.institutionAuthority (${v2.institutionAuthority}) !== v1.bankAuthority (${v1.bankAuthority})`)
  }
  if (!sameAddress(v2.releaseAuthority, v1.releaseAuthority)) {
    throw Error(`Trust root mismatch: v2.releaseAuthority (${v2.releaseAuthority}) !== v1.releaseAuthority (${v1.releaseAuthority})`)
  }
}

type BuilderResult<T> = { ok: true; value: T } | { ok: false; error: unknown }

function tryBuild<T>(fn: () => T): BuilderResult<T> {
  try {
    return { ok: true, value: fn() }
  } catch (error) {
    return { ok: false, error }
  }
}

export function contextV2(manifestChoice: ParsedManifestChoice, b: BundleV2) {
  const r = b.records
  const domain = b.domain as unknown as RecordDomain
  const mandateMsg = r.mandate.message
  const family = mandateMsg.family
  const validFamily = isValidFamily(family)

  const mandateRes = tryBuild(() => buildMandate(domain, mandateMsg))
  const requestRes = tryBuild(() => buildReleaseRequest(domain, r.releaseRequest.message))
  const singleAckRes = tryBuild(() => buildDeliveryAck(domain, r.deliveryAck.message))
  const ackEntries = r.deliveryAcks && r.deliveryAcks.length > 0 ? r.deliveryAcks : [r.deliveryAck]
  const ackResults = ackEntries.map(entry => tryBuild(() => buildDeliveryAck(domain, entry.message)))

  const singleReceiptRes = tryBuild(() => buildReleaseReceipt(domain, r.releaseReceipt.message))
  const receiptEntries = r.releaseReceipts && r.releaseReceipts.length > 0 ? r.releaseReceipts : [r.releaseReceipt]
  const receiptResults = receiptEntries.map(entry => tryBuild(() => buildReleaseReceipt(domain, entry.message)))

  const alphaRes = r.alpha && validFamily ? tryBuild(() => buildQuoteEnvelope(domain, mandateMsg, r.alpha!.message)) : undefined
  const betaRes = r.beta && validFamily ? tryBuild(() => buildQuoteEnvelope(domain, mandateMsg, r.beta!.message)) : undefined
  const acceptanceRes = r.acceptance && validFamily ? tryBuild(() => buildOrderAcceptance(domain, mandateMsg, r.acceptance!.message)) : undefined
  const actionRes = validFamily ? tryBuild(() => buildActionRecord(domain, mandateMsg, r.actionRecord.message)) : undefined
  const countersignRes = r.countersign ? tryBuild(() => buildCountersign(domain, r.countersign!.message)) : undefined
  const approvalRes = r.releaseApproval ? tryBuild(() => buildReleaseApproval(domain, r.releaseApproval!.message)) : undefined
  const refusalRes = r.releaseRefusal ? tryBuild(() => buildReleaseRefusal(domain, r.releaseRefusal!.message)) : undefined

  const lastAckRes = ackResults.at(-1)
  const lastReceiptRes = receiptResults.at(-1)
  const digests: Record<string, Hex | undefined> = {
    mandate: mandateRes.ok ? mandateRes.value.digest : undefined,
    alpha: alphaRes?.ok ? alphaRes.value.digest : undefined,
    beta: betaRes?.ok ? betaRes.value.digest : undefined,
    acceptance: acceptanceRes?.ok ? acceptanceRes.value.digest : undefined,
    releaseRequest: requestRes.ok ? requestRes.value.digest : undefined,
    deliveryAck: lastAckRes && lastAckRes.ok ? lastAckRes.value.digest : undefined,
    releaseReceipt: lastReceiptRes && lastReceiptRes.ok ? lastReceiptRes.value.digest : undefined,
    actionRecord: actionRes?.ok ? actionRes.value.digest : undefined,
    countersign: countersignRes?.ok ? countersignRes.value.digest : undefined,
    releaseApproval: approvalRes?.ok ? approvalRes.value.digest : undefined,
    releaseRefusal: refusalRes?.ok ? refusalRes.value.digest : undefined,
  }

  let winner: 'alpha' | 'beta' | undefined
  if (r.acceptance && digests.alpha && sameHash(digests.alpha, r.acceptance.message.selectedQuoteHash)) winner = 'alpha'
  else if (r.acceptance && digests.beta && sameHash(digests.beta, r.acceptance.message.selectedQuoteHash)) winner = 'beta'

  const id = mandateMsg.taskId
  const evidence =
    digests.mandate && digests.releaseReceipt && digests.actionRecord
      ? evidenceBundleHash(
          id,
          digests.mandate,
          winner && digests[winner] ? digests[winner]! : zeroHash,
          family === FAMILY_PURCHASING && digests.acceptance ? digests.acceptance : zeroHash,
          digests.releaseReceipt,
          digests.actionRecord,
          digests.countersign ?? zeroHash,
        )
      : undefined

  return {
    manifestChoice,
    b,
    domain,
    r,
    family,
    validFamily,
    id,
    winner,
    evidence,
    digests,
    singleAckRes,
    ackEntries,
    ackResults,
    singleReceiptRes,
    receiptEntries,
    receiptResults,
    results: {
      mandateRes,
      alphaRes,
      betaRes,
      acceptanceRes,
      requestRes,
      actionRes,
      countersignRes,
      approvalRes,
      refusalRes,
    },
  }
}

export type ContextV2 = ReturnType<typeof contextV2>

async function recoverLowS(digest: Hex, signature: string): Promise<Address> {
  if (
    !/^0x[0-9a-f]{128}1[bc]$/i.test(signature) ||
    BigInt('0x' + signature.slice(66, 130)) > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n
  ) {
    throw Error('invalid signature')
  }
  return recoverAddress({ hash: digest, signature: signature as Hex })
}

export async function signaturesV2(
  ctx: ContextV2,
): Promise<{ stage: Stage; signatureCount: { verified: number; total: number } }> {
  const {
    manifestChoice,
    b,
    r,
    family,
    validFamily,
    winner,
    digests,
    singleAckRes,
    ackEntries,
    ackResults,
    singleReceiptRes,
    receiptEntries,
    receiptResults,
  } = ctx
  const failures: Failure[] = []
  let sigTotal = 0
  let sigVerified = 0

  if (!validFamily || familyCodeToLetter[family] !== b.family) {
    failures.push({ code: 'BAD_FAMILY', subject: 'mandate.family' })
  }

  const expectsV1Manifest = family === FAMILY_PURCHASING
  const wrongManifest =
    !validFamily ||
    (expectsV1Manifest && manifestChoice.kind !== 'v1') ||
    (!expectsV1Manifest && manifestChoice.kind !== 'v2')

  if (wrongManifest) {
    failures.push({ code: 'WRONG_MANIFEST', subject: 'manifest' })
    return { stage: checked(failures), signatureCount: { verified: 0, total: 0 } }
  }

  const verifySig = async (subject: string, digest: Hex | undefined, sig: string, expectedSigner: Address | undefined) => {
    sigTotal += 1
    if (!digest) {
      failures.push({ code: 'BAD_SIGNATURE', subject })
      return
    }
    try {
      const recovered = await recoverLowS(digest, sig)
      if (!expectedSigner) {
        failures.push({ code: 'UNTRUSTED_AUTHORITY', subject })
      } else if (!sameAddress(recovered, expectedSigner)) {
        failures.push({ code: 'UNTRUSTED_AUTHORITY', subject })
      } else {
        sigVerified += 1
      }
    } catch {
      failures.push({ code: 'BAD_SIGNATURE', subject })
    }
  }

  if (manifestChoice.kind === 'v1') {
    const m = manifestChoice.manifest
    if (
      b.domain.name !== 'EvidenceVault' ||
      b.domain.version !== '1' ||
      b.domain.chainId !== m.chainId ||
      !sameAddress(b.domain.verifyingContract, m.settlementVault)
    ) {
      failures.push({ code: 'WRONG_DOMAIN', subject: 'domain' })
    }
    if (!sameAddress(r.mandate.message.agent, m.buyerAgent)) {
      failures.push({ code: 'UNTRUSTED_AUTHORITY', subject: 'mandate.agent' })
    }
    await verifySig('mandate', digests.mandate, r.mandate.signature, m.bankAuthority)
    if (r.alpha) {
      if (!sameAddress(r.alpha.message.providerSigner, m.providers.alpha.signer)) {
        failures.push({ code: 'UNTRUSTED_AUTHORITY', subject: 'alpha.providerSigner' })
      }
      await verifySig('alpha', digests.alpha, r.alpha.signature, m.providers.alpha.signer)
    }
    if (r.beta) {
      if (!sameAddress(r.beta.message.providerSigner, m.providers.beta.signer)) {
        failures.push({ code: 'UNTRUSTED_AUTHORITY', subject: 'beta.providerSigner' })
      }
      await verifySig('beta', digests.beta, r.beta.signature, m.providers.beta.signer)
    }
    if (r.acceptance) {
      await verifySig('acceptance', digests.acceptance, r.acceptance.signature, m.buyerAgent)
    }
    await verifySig('releaseRequest', digests.releaseRequest, r.releaseRequest.signature, m.buyerAgent)

    const selectedSigner = winner ? m.providers[winner].signer : undefined
    if (!winner) {
      sigTotal += r.deliveryAcks ? r.deliveryAcks.length + 2 : 2
      failures.push({ code: 'NO_SELECTED_QUOTE', subject: 'deliveryAck' })
      failures.push({ code: 'NO_SELECTED_QUOTE', subject: 'actionRecord' })
    } else {
      await verifySig('deliveryAck', singleAckRes.ok ? singleAckRes.value.digest : undefined, r.deliveryAck.signature, selectedSigner)
      if (r.deliveryAcks) {
        for (let i = 0; i < ackEntries.length; i++) {
          const ar = ackResults[i]
          await verifySig(`deliveryAcks[${i}]`, ar?.ok ? ar.value.digest : undefined, ackEntries[i]!.signature, selectedSigner)
        }
      }
      await verifySig('actionRecord', digests.actionRecord, r.actionRecord.signature, selectedSigner)
    }
    // Check separate records.releaseReceipt as well as every entry in releaseReceipts (Item 11)
    await verifySig('releaseReceipt', singleReceiptRes.ok ? singleReceiptRes.value.digest : undefined, r.releaseReceipt.signature, m.releaseAuthority)
    if (r.releaseReceipts) {
      for (let i = 0; i < receiptEntries.length; i++) {
        const rr = receiptResults[i]
        await verifySig(`releaseReceipts[${i}]`, rr?.ok ? rr.value.digest : undefined, receiptEntries[i]!.signature, m.releaseAuthority)
      }
    }
    if (r.countersign) failures.push({ code: 'UNTRUSTED_AUTHORITY', subject: 'countersign' })
    if (r.releaseApproval) failures.push({ code: 'UNTRUSTED_AUTHORITY', subject: 'releaseApproval' })
    if (r.releaseRefusal) {
      await verifySig('releaseRefusal', digests.releaseRefusal, r.releaseRefusal.signature, m.releaseAuthority)
    }
    return { stage: checked(failures), signatureCount: { verified: sigVerified, total: sigTotal } }
  }

  const m = manifestChoice.manifest
  if (
    b.domain.name !== 'EvidenceVault' ||
    b.domain.version !== '1' ||
    b.domain.chainId !== m.chainId ||
    !sameAddress(b.domain.verifyingContract, m.evidenceVault)
  ) {
    failures.push({ code: 'WRONG_DOMAIN', subject: 'domain' })
  }

  const agent = getAddress(r.mandate.message.agent)
  const allowedRoles = m.agentRoles[agent]
  if (!allowedRoles || !allowedRoles.includes(b.openings.roleName)) {
    failures.push({ code: 'UNTRUSTED_AUTHORITY', subject: 'mandate.agentRoles' })
  }
  if (!sameHash(humanRoleHash(b.openings.roleName), r.mandate.message.humanRoleHash)) {
    failures.push({ code: 'UNTRUSTED_AUTHORITY', subject: 'mandate.humanRoleHash' })
  }

  await verifySig('mandate', digests.mandate, r.mandate.signature, m.institutionAuthority)
  await verifySig('releaseRequest', digests.releaseRequest, r.releaseRequest.signature, agent)
  await verifySig('deliveryAck', singleAckRes.ok ? singleAckRes.value.digest : undefined, r.deliveryAck.signature, agent)
  if (r.deliveryAcks) {
    for (let i = 0; i < ackEntries.length; i++) {
      const ar = ackResults[i]
      await verifySig(`deliveryAcks[${i}]`, ar?.ok ? ar.value.digest : undefined, ackEntries[i]!.signature, agent)
    }
  }
  await verifySig('releaseReceipt', singleReceiptRes.ok ? singleReceiptRes.value.digest : undefined, r.releaseReceipt.signature, m.releaseAuthority)
  if (r.releaseReceipts) {
    for (let i = 0; i < receiptEntries.length; i++) {
      const rr = receiptResults[i]
      await verifySig(`releaseReceipts[${i}]`, rr?.ok ? rr.value.digest : undefined, receiptEntries[i]!.signature, m.releaseAuthority)
    }
  }
  await verifySig('actionRecord', digests.actionRecord, r.actionRecord.signature, agent)

  const expectedOfficer = m.agentOfficers[agent]
  if (r.countersign) {
    await verifySig('countersign', digests.countersign, r.countersign.signature, expectedOfficer)
  } else if (r.mandate.message.countersignRequired && !expectedOfficer) {
    failures.push({ code: 'UNTRUSTED_AUTHORITY', subject: 'countersign' })
  }
  if (r.releaseApproval) {
    await verifySig('releaseApproval', digests.releaseApproval, r.releaseApproval.signature, expectedOfficer)
  }
  if (r.releaseRefusal) {
    await verifySig('releaseRefusal', digests.releaseRefusal, r.releaseRefusal.signature, m.releaseAuthority)
  }

  return { stage: checked(failures), signatureCount: { verified: sigVerified, total: sigTotal } }
}

function timestampFailures(times: TaskTimestamps): Failure[] {
  const failures: Failure[] = []
  for (const [left, right] of requiredTimestampPairs(times)) {
    const a = times[left]
    const b = times[right]
    if (a === undefined || b === undefined) continue
    const strict = (left === 'requestedAt' && right === 'approvedAt') || (left === 'approvedAt' && right === 'authorizedAt')
    const bad = strict ? a >= b : a > b
    if (bad) {
      failures.push({ code: 'TIME_ORDER', subject: `${left} ${strict ? '<' : '<='} ${right}` })
    }
  }
  return failures
}

export function linksV2(ctx: ContextV2): Stage {
  const {
    manifestChoice,
    b,
    domain,
    r,
    family,
    validFamily,
    id,
    winner,
    evidence,
    digests,
    singleAckRes,
    ackEntries,
    ackResults,
    singleReceiptRes,
    receiptEntries,
    receiptResults,
    results,
  } = ctx
  const failures: Failure[] = []
  const check = (ok: boolean, code: Code, subject: string) => {
    if (!ok) failures.push({ code, subject })
  }
  const link = (subject: string, actual: Hex | undefined, expected: Hex | undefined) => {
    check(Boolean(actual && expected && sameHash(actual, expected)), 'LINK_MISMATCH', subject)
  }

  const mandate = r.mandate.message
  const request = r.releaseRequest.message
  const action = r.actionRecord.message
  const o = b.openings

  if (!validFamily || familyCodeToLetter[family] !== b.family || b.schema !== familyToSchema[family]) {
    failures.push({ code: 'BAD_FAMILY', subject: 'mandate.family' })
    return checked(failures)
  }

  const normalizedRecords: Record<string, unknown> = { ...r }
  delete normalizedRecords.releaseReceipts
  delete normalizedRecords.deliveryAcks
  try {
    assertBundleRecordKeys(family, normalizedRecords, {
      countersignRequired: mandate.countersignRequired,
      approvalPresent: Boolean(r.releaseApproval),
    })
  } catch {
    failures.push({ code: 'LINK_MISMATCH', subject: 'records' })
  }

  if (!results.mandateRes.ok) {
    failures.push({ code: 'FEE_ABOVE_CAP', subject: 'mandate.maxFee' })
  }
  if (family !== FAMILY_PURCHASING) {
    check(mandate.maxFee === 0n, 'FEE_MISMATCH', 'mandate.maxFee')
    check(action.invoicedFee === 0n, 'FEE_MISMATCH', 'actionRecord.invoicedFee')
    check(sameAddress(action.payoutRecipient, zeroAddress), 'RECIPIENT_MISMATCH', 'actionRecord.payoutRecipient')
  }
  if (family !== FAMILY_REPORTING) {
    check(sameHash(action.artifactHash, zeroHash), 'BAD_ARTIFACT_HASH', 'actionRecord.artifactHash')
  } else {
    check(!sameHash(action.artifactHash, zeroHash), 'BAD_ARTIFACT_HASH', 'actionRecord.artifactHash')
  }

  if (results.actionRes && !results.actionRes.ok && failures.length === 0) {
    failures.push({ code: 'LINK_MISMATCH', subject: 'actionRecord' })
  }
  if (results.refusalRes && !results.refusalRes.ok) {
    failures.push({ code: 'BAD_REASON_CODE', subject: 'releaseRefusal.reasonCode' })
  }
  if (r.releaseRefusal && !isValidRefusalReasonCode(r.releaseRefusal.message.reasonCode)) {
    failures.push({ code: 'BAD_REASON_CODE', subject: 'releaseRefusal.reasonCode' })
  }

  for (const [k, envelope] of Object.entries(r)) {
    if (!envelope) continue
    if (Array.isArray(envelope)) {
      for (let i = 0; i < envelope.length; i++) {
        link(`${k}[${i}].taskId`, envelope[i]!.message.taskId, id)
      }
    } else {
      link(`${k}.taskId`, (envelope as { message: { taskId: Hex } }).message.taskId, id)
    }
  }

  check(sameHash(humanRoleHash(o.roleName), mandate.humanRoleHash), 'OPENING_MISMATCH', 'mandate.humanRoleHash')
  check(
    sameHash(commitFieldSet(o.mandate.mandatePolicySalt, o.mandate.allowedNames), mandate.allowedFieldsCommit),
    'OPENING_MISMATCH',
    'mandate.allowedFieldsCommit',
  )

  // Per-item delivery / receipt count matching & limits (Items 13, 14)
  check(ackEntries.length === receiptEntries.length, 'LINK_MISMATCH', 'deliveryAcks.length')
  check(request.itemCount >= 1 && request.itemCount === receiptEntries.length, 'LIMIT_EXCEEDED', 'releaseRequest.itemCount')

  let approvedAt: bigint | undefined
  if (r.releaseApproval) {
    const approval = r.releaseApproval.message
    approvedAt = approval.approvedAt
    link('releaseApproval.releaseRequestHash', approval.releaseRequestHash, digests.releaseRequest)
    check(request.itemCount >= 1 && request.itemCount <= approval.approvedItems, 'LIMIT_EXCEEDED', 'releaseApproval.approvedItems')
    for (let i = 0; i < receiptEntries.length; i++) {
      link(`receipt[${i}].approvalHash`, receiptEntries[i]!.message.approvalHash, digests.releaseApproval)
    }
  } else {
    check(request.itemCount >= 1 && request.itemCount <= mandate.maxItems, 'LIMIT_EXCEEDED', 'releaseRequest.itemCount.maxItems')
    check(
      request.itemCount >= 1 && request.itemCount <= mandate.maxItemsPerHour,
      'LIMIT_EXCEEDED',
      'releaseRequest.itemCount.maxItemsPerHour',
    )
    for (let i = 0; i < receiptEntries.length; i++) {
      link(`receipt[${i}].approvalHash`, receiptEntries[i]!.message.approvalHash, zeroHash)
    }
  }

  let expectedReleasedCommit: Hex = request.requestedFieldsCommit
  if (family === FAMILY_PURCHASING) {
    const acceptance = r.acceptance?.message
    check(Boolean(r.alpha), 'LINK_MISMATCH', 'records.alpha')
    check(Boolean(r.beta), 'LINK_MISMATCH', 'records.beta')
    check(Boolean(acceptance), 'LINK_MISMATCH', 'records.acceptance')
    check(Boolean(o.alpha), 'OPENING_MISMATCH', 'openings.alpha')
    check(Boolean(o.beta), 'OPENING_MISMATCH', 'openings.beta')

    if (r.alpha) {
      link('alpha.mandateHash', r.alpha.message.mandateHash, digests.mandate)
      if (o.alpha) {
        check(
          sameHash(commitFieldSet(o.alpha.quoteFieldsSalt, o.alpha.requiredNames), r.alpha.message.requiredFieldsCommit),
          'OPENING_MISMATCH',
          'alpha.requiredFieldsCommit',
        )
        check(
          o.alpha.requiredNames.length === r.alpha.message.requiredFieldCount &&
            new Set(o.alpha.requiredNames).size === r.alpha.message.requiredFieldCount,
          'OPENING_MISMATCH',
          'alpha.requiredFieldCount',
        )
      }
    }
    if (r.beta) {
      link('beta.mandateHash', r.beta.message.mandateHash, digests.mandate)
      if (o.beta) {
        check(
          sameHash(commitFieldSet(o.beta.quoteFieldsSalt, o.beta.requiredNames), r.beta.message.requiredFieldsCommit),
          'OPENING_MISMATCH',
          'beta.requiredFieldsCommit',
        )
        check(
          o.beta.requiredNames.length === r.beta.message.requiredFieldCount &&
            new Set(o.beta.requiredNames).size === r.beta.message.requiredFieldCount,
          'OPENING_MISMATCH',
          'beta.requiredFieldCount',
        )
      }
    }
    if (acceptance) {
      link('acceptance.mandateHash', acceptance.mandateHash, digests.mandate)
      check(Boolean(winner), 'NO_SELECTED_QUOTE', 'acceptance.selectedQuoteHash')
      if (digests.alpha && digests.beta) {
        link('acceptance.consideredQuotesRoot', acceptance.consideredQuotesRoot, consideredQuotesRoot([digests.alpha, digests.beta]))
      }
      link('releaseRequest.parentHash', request.parentHash, digests.acceptance)
      check(action.invoicedFee === acceptance.agreedFee, 'FEE_MISMATCH', 'actionRecord.invoicedFee')
      check(action.invoicedFee <= mandate.maxFee, 'FEE_ABOVE_CAP', 'actionRecord.invoicedFee')
    }
    // Always run signed-message comparisons for the winning quote regardless of opening presence (Item 12)
    if (winner && r[winner] && acceptance) {
      const q = r[winner]!.message
      expectedReleasedCommit = q.requiredFieldsCommit
      link('releaseRequest.requestedFieldsCommit', request.requestedFieldsCommit, q.requiredFieldsCommit)
      check(q.fee === acceptance.agreedFee, 'FEE_MISMATCH', 'acceptance.agreedFee')
      check(q.fee <= mandate.maxFee, 'FEE_ABOVE_CAP', winner + '.fee')
      const pinned = manifestChoice.kind === 'v1' ? manifestChoice.manifest.providers[winner].payoutRecipient : q.payoutRecipient
      check(sameAddress(q.payoutRecipient, pinned), 'RECIPIENT_MISMATCH', winner + '.payoutRecipient')
      check(sameAddress(acceptance.payoutRecipient, pinned), 'RECIPIENT_MISMATCH', 'acceptance.payoutRecipient')
      check(sameAddress(action.payoutRecipient, pinned), 'RECIPIENT_MISMATCH', 'actionRecord.payoutRecipient')
      if (o[winner]) {
        check(
          o[winner]!.requiredNames.every(name => o.mandate.allowedNames.includes(name)),
          'FIELD_NOT_ALLOWED',
          winner + '.requiredNames',
        )
      }
    }
  } else {
    link('releaseRequest.parentHash', request.parentHash, digests.mandate)
    if (!o.releaseRequest) {
      failures.push({ code: 'OPENING_MISMATCH', subject: 'openings.releaseRequest' })
    } else {
      check(
        sameHash(
          commitFieldSet(o.releaseRequest.quoteFieldsSalt, o.releaseRequest.requestedNames),
          request.requestedFieldsCommit,
        ),
        'OPENING_MISMATCH',
        'releaseRequest.requestedFieldsCommit',
      )
      check(
        o.releaseRequest.requestedNames.length >= 1 &&
          o.releaseRequest.requestedNames.every(name => o.mandate.allowedNames.includes(name)),
        'FIELD_NOT_ALLOWED',
        'openings.releaseRequest.requestedNames',
      )
      check(
        canonicalSortedUniqueJson(o.releaseRequest.requestedNames) === canonicalSortedUniqueJson(o.mandate.allowedNames),
        'OPENING_MISMATCH',
        'openings.releaseRequest.requestedNames',
      )
    }
  }

  // Exact tail equality checks when array form is provided (Items 11 & 13)
  const tailAckRes = ackResults.at(-1)
  if (r.deliveryAcks && r.deliveryAcks.length > 0 && tailAckRes && tailAckRes.ok) {
    const tailSig = ackEntries.at(-1)!.signature
    if (
      !singleAckRes.ok ||
      !sameHash(tailAckRes.value.digest, singleAckRes.value.digest) ||
      tailSig.toLowerCase() !== r.deliveryAck.signature.toLowerCase()
    ) {
      failures.push({ code: 'LINK_MISMATCH', subject: 'deliveryAcks.last' })
    }
  }

  const tailReceiptRes = receiptResults.at(-1)
  if (r.releaseReceipts && r.releaseReceipts.length > 0 && tailReceiptRes && tailReceiptRes.ok) {
    const tailSig = receiptEntries.at(-1)!.signature
    if (
      !singleReceiptRes.ok ||
      !sameHash(tailReceiptRes.value.digest, singleReceiptRes.value.digest) ||
      tailSig.toLowerCase() !== r.releaseReceipt.signature.toLowerCase()
    ) {
      failures.push({ code: 'LINK_MISMATCH', subject: 'releaseReceipts.last' })
    }
  }

  // Check every receipt & every deliveryAck (Items 13, 14)
  const seenDeliveryIds = new Set<string>()
  const seenCommitments = new Set<string>()
  for (let i = 0; i < receiptEntries.length; i++) {
    const rec = receiptEntries[i]!.message
    const ack = ackEntries[Math.min(i, ackEntries.length - 1)]!.message
    const ackRes = ackResults[Math.min(i, ackResults.length - 1)]
    const ackDigest = ackRes && ackRes.ok ? ackRes.value.digest : undefined

    link(`ack[${i}].releasedFieldsCommit`, ack.releasedFieldsCommit, expectedReleasedCommit)
    link(`receipt[${i}].releasedFieldsCommit`, rec.releasedFieldsCommit, expectedReleasedCommit)
    link(`ack[${i}].releaseRequestHash`, ack.releaseRequestHash, digests.releaseRequest)
    link(`receipt[${i}].releaseRequestHash`, rec.releaseRequestHash, digests.releaseRequest)
    link(`receipt[${i}].deliveryId`, rec.deliveryId, ack.deliveryId)
    link(`receipt[${i}].deliveryAckHash`, rec.deliveryAckHash, ackDigest)

    check(!sameHash(ack.deliveryId, zeroHash), 'LINK_MISMATCH', `ack[${i}].deliveryId`)
    check(!seenDeliveryIds.has(ack.deliveryId.toLowerCase()), 'LINK_MISMATCH', `ack[${i}].deliveryId.unique`)
    seenDeliveryIds.add(ack.deliveryId.toLowerCase())

    check(!sameHash(ack.recordCommitment, zeroHash), 'LINK_MISMATCH', `ack[${i}].recordCommitment`)
    check(!seenCommitments.has(ack.recordCommitment.toLowerCase()), 'LINK_MISMATCH', `ack[${i}].recordCommitment.unique`)
    seenCommitments.add(ack.recordCommitment.toLowerCase())
  }
  if (ackEntries.length === 1) {
    if (digests.releaseRequest) {
      link('deliveryAck.deliveryId', ackEntries[0]!.message.deliveryId, deliveryId(id, digests.releaseRequest))
    }
    link('deliveryAck.recordCommitment', ackEntries[0]!.message.recordCommitment, mandate.recordCommitment)
  }

  const receiptMsgs: ReleaseReceipt[] = receiptEntries.map(x => x.message)
  try {
    verifyReceiptChain(domain, request.parentHash, receiptMsgs, action.releaseReceiptHash)
  } catch {
    failures.push({ code: 'LINK_MISMATCH', subject: 'releaseReceipt.chain' })
  }

  const verdict = o.result.verdictCode
  check(isValidVerdictCode(verdict) && verdictsByFamily[family]!.includes(verdict), 'BAD_VERDICT', 'openings.result.verdictCode')
  if (isValidVerdictCode(verdict)) {
    check(
      sameHash(outcomeCommit(id, o.result.resultOutcomeSalt, verdict), action.outcomeCommit),
      'OPENING_MISMATCH',
      'actionRecord.outcomeCommit',
    )
  }
  check(action.checkCompleted === true, 'CHECK_INCOMPLETE', 'actionRecord.checkCompleted')

  // Countersignature rule follows the signed Mandate.countersignRequired flag (Item 16)
  // Register opening is required whenever a Countersign is present (Item 12)
  if (mandate.countersignRequired && !r.countersign) {
    failures.push({ code: 'MISSING_COUNTERSIGN', subject: 'countersign' })
  }
  if (r.countersign) {
    link('countersign.actionRecordHash', r.countersign.message.actionRecordHash, digests.actionRecord)
    check(
      !sameHash(r.countersign.message.registerEntryHash, zeroHash),
      'OPENING_MISMATCH',
      'countersign.registerEntryHash',
    )
    if (!o.registerEntry) {
      failures.push({ code: 'OPENING_MISMATCH', subject: 'openings.registerEntry' })
    } else {
      const expectedReg = registerEntryHash(
        o.registerEntry.name,
        o.registerEntry.role,
        o.registerEntry.status,
        o.registerEntry.asOfDate,
      )
      link('countersign.registerEntryHash', r.countersign.message.registerEntryHash, expectedReg)
    }
  }

  if (b.expectedDigests?.evidenceBundleHash && evidence) {
    link('expectedDigests.evidenceBundleHash', evidence, b.expectedDigests.evidenceBundleHash)
  }

  // Time bounds checked for EVERY receipt against its own signed times (Item 15)
  const seenTimeFailures = new Set<string>()
  for (let i = 0; i < receiptMsgs.length; i++) {
    const rec = receiptMsgs[i]!
    const ack = ackEntries[Math.min(i, ackEntries.length - 1)]!.message
    const perReceiptTimes: TaskTimestamps = {
      issuedAt: mandate.issuedAt,
      expiry: mandate.expiry,
      quotedAt: winner ? r[winner]?.message.quotedAt : undefined,
      quoteExpiry: winner ? r[winner]?.message.quoteExpiry : undefined,
      acceptedAt: r.acceptance?.message.acceptedAt,
      requestedAt: request.requestedAt,
      approvedAt,
      authorizedAt: rec.authorizedAt,
      ackedAt: ack.ackedAt,
      releasedAt: rec.releasedAt,
      completedAt: action.completedAt,
      signedAt: r.countersign?.message.signedAt,
    }
    for (const tf of timestampFailures(perReceiptTimes)) {
      const key = tf.code + ':' + tf.subject
      if (!seenTimeFailures.has(key)) {
        seenTimeFailures.add(key)
        failures.push(tf)
      }
    }
    if (i > 0 && receiptMsgs[i - 1]!.releasedAt > rec.authorizedAt) {
      failures.push({ code: 'TIME_ORDER', subject: `releaseReceipts[${i - 1}].releasedAt <= [${i}].authorizedAt` })
    }
  }

  return checked(failures)
}

export function feeReportV2({ r, family }: ContextV2): Report['fees'] {
  if (family === FAMILY_PURCHASING && r.alpha && r.beta && r.acceptance) {
    return Object.fromEntries(
      Object.entries({
        maxFee: r.mandate.message.maxFee,
        alphaFee: r.alpha.message.fee,
        betaFee: r.beta.message.fee,
        agreedFee: r.acceptance.message.agreedFee,
        invoicedFee: r.actionRecord.message.invoicedFee,
      }).map(([k, n]) => [k, { baseUnits: n.toString(), formatted: formatUnits(n, 6) }]),
    )
  }
  return Object.fromEntries(
    Object.entries({
      maxFee: r.mandate.message.maxFee,
      invoicedFee: r.actionRecord.message.invoicedFee,
    }).map(([k, n]) => [k, { baseUnits: n.toString(), formatted: n.toString() }]),
  )
}

export async function verifyV2(manifestChoice: ParsedManifestChoice, bundle: BundleV2, offlineReason = 'offline'): Promise<Report> {
  const ctx = contextV2(manifestChoice, bundle)
  const { stage: stage1, signatureCount } = await signaturesV2(ctx)
  const stage2 = linksV2(ctx)
  const stage3: Stage = { status: 'UNCONFIRMED', failures: [], reason: offlineReason }
  return { stage1, stage2, stage3, fees: feeReportV2(ctx), signatureCount }
}
