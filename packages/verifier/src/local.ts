import { formatUnits, recoverAddress, type Hex } from 'viem'
import { commitFieldSet, consideredQuotesRoot, deliveryId, evidenceBundleHash, hashRecord, outcomeCommit, validateTimestamps, type OrderTimestamps } from '../.build/shared/index.js'
import { providers, recordKeys, types, type Bundle, type Manifest, type RecordKey } from './input.js'
import { checked, type Code, type Failure } from './report.js'

export function orderContext(m: Manifest, b: Bundle) {
  const r = b.records
  const digests = Object.fromEntries(recordKeys.map(k =>
    [k, hashRecord(b.domain, types[k], r[k].message)])) as Record<RecordKey, Hex>
  const winner = providers.find(k => digests[k] === r.acceptance.message.selectedQuoteHash)
  const id = r.mandate.message.orderId
  const evidence = winner && evidenceBundleHash(id, digests.mandate, digests[winner], digests.acceptance, digests.releaseReceipt, digests.result)
  return { m, b, r, digests, winner, id, evidence }
}
export type Order = ReturnType<typeof orderContext>

export async function signatures({ m, b, r, digests, winner }: Order) {
  const failures: Failure[] = []
  if (b.domain.chainId !== m.chainId || b.domain.verifyingContract !== m.settlementVault)
    failures.push({ code: 'WRONG_DOMAIN', subject: 'domain' })
  const selectedSigner = winner && m.providers[winner].signer
  const expected = {
    mandate: m.bankAuthority, alpha: m.providers.alpha.signer, beta: m.providers.beta.signer,
    acceptance: m.buyerAgent, releaseRequest: m.buyerAgent, releaseReceipt: m.releaseAuthority,
    deliveryAck: selectedSigner, result: selectedSigner,
  }
  for (const k of recordKeys) {
    const sig = r[k].signature
    try {
      if (!/^0x[\da-f]{128}1[bc]$/i.test(sig) ||
          BigInt('0x' + sig.slice(66,130)) > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n)
        throw Error('invalid signature')
      const signer = await recoverAddress({ hash: digests[k], signature: sig as Hex })
      if (!expected[k]) failures.push({ code: 'NO_SELECTED_QUOTE', subject: k })
      else if (signer !== expected[k]) failures.push({ code: 'UNTRUSTED_AUTHORITY', subject: k })
    } catch {
      failures.push({ code: 'BAD_SIGNATURE', subject: k })
    }
  }
  if (r.mandate.message.buyerAgent !== m.buyerAgent)
    failures.push({ code: 'UNTRUSTED_AUTHORITY', subject: 'mandate.buyerAgent' })
  for (const k of providers) if (r[k].message.providerSigner !== m.providers[k].signer)
    failures.push({ code: 'UNTRUSTED_AUTHORITY', subject: k + '.providerSigner' })
  return checked(failures)
}

type QuoteTime = Pick<OrderTimestamps, 'quotedAt' | 'quoteExpiry'>

function timeFailures(base: Omit<OrderTimestamps, keyof QuoteTime>, quote?: QuoteTime): Failure[] {
  if (quote && !validateTimestamps({ ...base, ...quote })) return []
  const times = { ...base, ...quote }
  const pairs = [
    ['issuedAt','quotedAt'], ['quotedAt','acceptedAt'], ['acceptedAt','requestedAt'], ['requestedAt','authorizedAt'],
    ['authorizedAt','ackedAt'], ['ackedAt','releasedAt'], ['releasedAt','completedAt'], ['acceptedAt','quoteExpiry'],
    ['authorizedAt','quoteExpiry'], ['authorizedAt','expiry'],
  ] as const
  return pairs.flatMap(([a,b]) => {
    const left = times[a], right = times[b]
    return left !== undefined && right !== undefined && left > right
      ? [{ code: 'TIME_ORDER' as const, subject: a + ' <= ' + b }] : []
  })
}

export function links({ m, b, r, digests: d, winner, id }: Order) {
  const failures: Failure[] = []
  const check = (ok: boolean, code: Code, subject: string) => { if (!ok) failures.push({ code, subject }) }
  const link = (subject: string, actual: Hex, expected: Hex) => check(actual === expected, 'LINK_MISMATCH', subject)
  const mandate = r.mandate.message, acceptance = r.acceptance.message, request = r.releaseRequest.message
  const ack = r.deliveryAck.message, receipt = r.releaseReceipt.message, result = r.result.message, o = b.openings
  for (const k of recordKeys) link(k + '.orderId', r[k].message.orderId, id)
  for (const k of providers) {
    const quote = r[k].message, opening = o[k]
    link(k + '.mandateHash', quote.mandateHash, d.mandate)
    check(commitFieldSet(opening.quoteFieldsSalt, opening.requiredNames) === quote.requiredFieldsCommit, 'OPENING_MISMATCH', k + '.requiredFieldsCommit')
    check(opening.requiredNames.length === quote.requiredFieldCount && new Set(opening.requiredNames).size === quote.requiredFieldCount, 'OPENING_MISMATCH', k + '.requiredFieldCount')
  }
  link('acceptance.mandateHash', acceptance.mandateHash, d.mandate)
  check(!!winner, 'NO_SELECTED_QUOTE', 'acceptance.selectedQuoteHash')
  link('acceptance.consideredQuotesRoot', acceptance.consideredQuotesRoot, consideredQuotesRoot([d.alpha, d.beta]))
  link('releaseRequest.acceptanceHash', request.acceptanceHash, d.acceptance)
  link('receipt.acceptanceHash', receipt.acceptanceHash, d.acceptance)
  const delivery = deliveryId(id, d.releaseRequest)
  link('deliveryAck.releaseRequestHash', ack.releaseRequestHash, d.releaseRequest)
  link('receipt.releaseRequestHash', receipt.releaseRequestHash, d.releaseRequest)
  link('deliveryAck.deliveryId', ack.deliveryId, delivery)
  link('receipt.deliveryId', receipt.deliveryId, delivery)
  link('receipt.deliveryAckHash', receipt.deliveryAckHash, d.deliveryAck)
  link('result.releaseReceiptHash', result.releaseReceiptHash, d.releaseReceipt)
  link('deliveryAck.recordCommitment', ack.recordCommitment, mandate.recordCommitment)
  check(commitFieldSet(o.mandate.mandatePolicySalt, o.mandate.allowedNames) === mandate.allowedFieldsCommit, 'OPENING_MISMATCH', 'mandate.allowedFieldsCommit')
  const verdict = o.result.verdictCode
  if (verdict !== 1 && verdict !== 2) failures.push({ code: 'BAD_VERDICT', subject: 'openings.result.verdictCode' })
  else check(outcomeCommit(id, o.result.resultOutcomeSalt, verdict) === result.outcomeCommit, 'OPENING_MISMATCH', 'result.outcomeCommit')
  check(result.checkCompleted, 'CHECK_INCOMPLETE', 'result.checkCompleted')
  check(acceptance.agreedFee === result.invoicedFee, 'FEE_MISMATCH', 'result.invoicedFee')
  check(acceptance.agreedFee <= mandate.maxFee, 'FEE_ABOVE_CAP', 'acceptance.agreedFee')
  check(result.invoicedFee <= mandate.maxFee, 'FEE_ABOVE_CAP', 'result.invoicedFee')
  if (winner) {
    const q = r[winner].message, pinned = m.providers[winner].payoutRecipient
    link('releaseRequest.requestedFieldsCommit', request.requestedFieldsCommit, q.requiredFieldsCommit)
    link('deliveryAck.releasedFieldsCommit', ack.releasedFieldsCommit, q.requiredFieldsCommit)
    link('receipt.releasedFieldsCommit', receipt.releasedFieldsCommit, q.requiredFieldsCommit)
    check(o[winner].requiredNames.every(name => o.mandate.allowedNames.includes(name)), 'FIELD_NOT_ALLOWED', winner + '.requiredNames')
    check(q.fee === acceptance.agreedFee, 'FEE_MISMATCH', 'acceptance.agreedFee')
    check(q.fee <= mandate.maxFee, 'FEE_ABOVE_CAP', winner + '.fee')
    for (const k of [winner, 'acceptance', 'result'] as const)
      check(r[k].message.payoutRecipient === pinned, 'RECIPIENT_MISMATCH', k + '.payoutRecipient')
  }
  failures.push(...timeFailures({
    issuedAt: mandate.issuedAt, expiry: mandate.expiry,
    acceptedAt: acceptance.acceptedAt, requestedAt: request.requestedAt, authorizedAt: receipt.authorizedAt,
    ackedAt: ack.ackedAt, releasedAt: receipt.releasedAt, completedAt: result.completedAt,
  }, winner ? r[winner].message : undefined))
  return checked(failures)
}

export function feeReport({ m, r }: Order) {
  return Object.fromEntries(Object.entries({
    maxFee: r.mandate.message.maxFee, alphaFee: r.alpha.message.fee, betaFee: r.beta.message.fee,
    agreedFee: r.acceptance.message.agreedFee, invoicedFee: r.result.message.invoicedFee,
  }).map(([key,n]) => [key, { baseUnits: n.toString(), formatted: formatUnits(n, m.paymentTokenDecimals) }]))
}
