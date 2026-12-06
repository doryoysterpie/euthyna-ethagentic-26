import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { recoverAddress } from 'viem'
import { mnemonicToAccount } from 'viem/accounts'
import {
  canonicalSortedUniqueJson, canonicalValue, commitFieldSet, consideredQuotesRoot, deliveryId,
  evidenceBundleHash, fieldLeaf, hashRecord, invoiceFields, outcomeCommit, recordCommitment,
  recordCommitmentFromLeaves, recordTypes, strictAddressWord, validateTimestamps,
} from '../src/index.ts'

const fixture = JSON.parse(readFileSync(new URL('../fixtures/order-fixture.json', import.meta.url)))
const { domain, records, openings, expectedDigests } = fixture
const { mandate, alpha, beta, acceptance, releaseRequest, deliveryAck, releaseReceipt, result } =
  Object.fromEntries(Object.entries(records).map(([name, signed]) => [name, signed.message]))
const { orderId } = mandate

test('canonicalizes nested line items and sorts unique names by UTF-8 bytes', () => {
  const line_items = [{ '2': 2, '10': { b: 1e-7, a: ['é', -0] } }]
  expect(canonicalValue({ line_items }, 'line_items')).toBe('[{"10":{"a":["é",0],"b":1e-7},"2":2}]')
  expect(canonicalSortedUniqueJson(['😀', 'a', '\uE000', 'a'])).toBe('["a","\uE000","😀"]')
  expect(() => canonicalValue({ line_items: [{ value: Infinity }] }, 'line_items')).toThrow()
  expect(() => canonicalValue({ line_items: [{ value: '\uD800' }] }, 'line_items')).toThrow()
})

test('recomputes eight signed digests, their openings and the evidence hash', async () => {
  const mnemonic = 'test test test test test test test test test test test junk'
  const accounts = Array.from({ length: 7 }, (_, addressIndex) => mnemonicToAccount(mnemonic, { addressIndex }).address)
  const signed = [
    ['mandate', 'Mandate', 0], ['alpha', 'QuoteEnvelope', 3], ['beta', 'QuoteEnvelope', 4],
    ['acceptance', 'OrderAcceptance', 2], ['releaseRequest', 'ReleaseRequest', 2],
    ['deliveryAck', 'DeliveryAck', 4], ['releaseReceipt', 'ReleaseReceipt', 1],
    ['result', 'VerificationResult', 4],
  ]
  const digest = {}
  for (const [key, type, signer] of signed) {
    const { message, signature } = records[key]
    const typed = { ...message }
    for (const field of recordTypes[type]) {
      if (['uint64', 'uint256'].includes(field.type)) typed[field.name] = BigInt(message[field.name])
    }
    digest[key] = hashRecord(domain, type, typed)
    expect(digest[key]).toBe(expectedDigests[key])
    expect(signature).toMatch(/^0x[0-9a-f]{130}$/i)
    expect(await recoverAddress({ hash: digest[key], signature })).toBe(accounts[signer])
    expect(message.orderId).toBe(orderId)
  }
  expect(mandate.buyerAgent).toBe(accounts[2])
  expect([alpha.providerSigner, beta.providerSigner, alpha.payoutRecipient, beta.payoutRecipient]).toEqual(accounts.slice(3))
  expect([acceptance.payoutRecipient, result.payoutRecipient]).toEqual([accounts[6], accounts[6]])
  expect(recordCommitment(orderId, fixture.invoice, fixture.fieldValueSalts)).toBe(mandate.recordCommitment)
  expect(deliveryAck.recordCommitment).toBe(mandate.recordCommitment)
  expect(commitFieldSet(openings.mandate.mandatePolicySalt, openings.mandate.allowedNames)).toBe(mandate.allowedFieldsCommit)
  for (const [key, quote] of [['alpha', alpha], ['beta', beta]]) {
    expect(commitFieldSet(openings[key].quoteFieldsSalt, openings[key].requiredNames)).toBe(quote.requiredFieldsCommit)
    expect(quote.requiredFieldCount).toBe(new Set(openings[key].requiredNames).size)
    expect(quote.mandateHash).toBe(digest.mandate)
  }
  expect(acceptance.mandateHash).toBe(digest.mandate)
  expect(acceptance.selectedQuoteHash).toBe(digest.beta)
  expect(releaseRequest.acceptanceHash).toBe(digest.acceptance)
  expect(releaseReceipt.acceptanceHash).toBe(digest.acceptance)
  expect(deliveryAck.releaseRequestHash).toBe(digest.releaseRequest)
  expect(releaseReceipt.releaseRequestHash).toBe(digest.releaseRequest)
  expect(deliveryAck.deliveryId).toBe(deliveryId(orderId, digest.releaseRequest))
  expect(releaseReceipt.deliveryId).toBe(deliveryAck.deliveryId)
  expect(result.releaseReceiptHash).toBe(digest.releaseReceipt)
  expect(outcomeCommit(orderId, openings.result.resultOutcomeSalt, openings.result.verdictCode)).toBe(result.outcomeCommit)
  expect(evidenceBundleHash(orderId, digest.mandate, digest.beta, digest.acceptance, digest.releaseReceipt, digest.result))
    .toBe(expectedDigests.evidenceBundleHash)
})

test('binds the four field sets to the winning quote opening', () => {
  const committed = commitFieldSet(openings.beta.quoteFieldsSalt, openings.beta.requiredNames)
  for (const actual of [beta.requiredFieldsCommit, releaseRequest.requestedFieldsCommit,
    deliveryAck.releasedFieldsCommit, releaseReceipt.releasedFieldsCommit]) {
    expect(actual).toBe(committed)
  }
})

test('substituting a DeliveryAck breaks the receipt link', () => {
  const digest = ack => hashRecord(domain, 'DeliveryAck', ack)
  expect(digest(deliveryAck)).toBe(releaseReceipt.deliveryAckHash)
  expect(digest({ ...deliveryAck, ackedAt: deliveryAck.ackedAt + 1 })).not.toBe(releaseReceipt.deliveryAckHash)
})

test('matches the accepted quote root for descending and ascending digests', () => {
  const ascending = [expectedDigests.alpha, expectedDigests.beta].sort()
  const descending = ascending.toReversed()
  expect(consideredQuotesRoot(descending)).toBe(acceptance.consideredQuotesRoot)
  expect(consideredQuotesRoot(ascending)).toBe(acceptance.consideredQuotesRoot)
})

const leaves = invoiceFields.map((field, index) =>
  fieldLeaf(orderId, index, fixture.fieldValueSalts[field], fixture.invoice))

test('rebuilds the fixture record commitment from nine schema-ordered leaves', () => {
  const root = recordCommitmentFromLeaves(orderId, leaves)
  expect(root).toBe(mandate.recordCommitment)
  expect(root).toBe(recordCommitment(orderId, fixture.invoice, fixture.fieldValueSalts))
})

test('rejects leaf counts other than nine', () => {
  for (const wrongCount of [[], leaves.slice(0, 8), [...leaves, leaves[0]]]) {
    expect(() => recordCommitmentFromLeaves(orderId, wrongCount)).toThrow(RangeError)
  }
})

test('substituting the losing quote breaks the considered quotes root', () => {
  const root = quote => consideredQuotesRoot([expectedDigests.beta, hashRecord(domain, 'QuoteEnvelope', quote)])
  expect(root(alpha)).toBe(acceptance.consideredQuotesRoot)
  expect(root({ ...alpha, fee: alpha.fee + 1 })).not.toBe(acceptance.consideredQuotesRoot)
})

const timestamps = {
  issuedAt: mandate.issuedAt, quotedAt: beta.quotedAt, acceptedAt: acceptance.acceptedAt,
  requestedAt: releaseRequest.requestedAt, authorizedAt: releaseReceipt.authorizedAt,
  ackedAt: deliveryAck.ackedAt, releasedAt: releaseReceipt.releasedAt, completedAt: result.completedAt,
  quoteExpiry: beta.quoteExpiry, expiry: mandate.expiry,
}
const times = Object.fromEntries(Object.entries(timestamps).map(([k, v]) => [k, BigInt(v)]))
test('accepts the fixture timestamps and inclusive boundaries', () => {
  expect(validateTimestamps(times)).toBeNull()
  const equal = Object.fromEntries(Object.keys(times).map(key => [key, 1n]))
  expect(validateTimestamps(equal)).toBeNull()
})

test.each([
  ['issuedAt', 'quotedAt'], ['quotedAt', 'acceptedAt'], ['acceptedAt', 'requestedAt'],
  ['requestedAt', 'authorizedAt'], ['authorizedAt', 'ackedAt'], ['ackedAt', 'releasedAt'],
  ['releasedAt', 'completedAt'], ['acceptedAt', 'quoteExpiry'], ['authorizedAt', 'quoteExpiry'],
  ['authorizedAt', 'expiry'],
])('rejects %s after %s', (left, right) => {
  expect(validateTimestamps({ ...times, [right]: times[left] - 1n })).toEqual([left, right])
})

test('SettlementEnvelope holds no string and has 65-byte signatures', () => {
  const run = spawnSync('tsc', ['-p', 'test/tsconfig.json'], { encoding: 'utf8' })
  expect(run.stdout + run.stderr).toBe('')
  expect(run.status).toBe(0)
}, 30000)

const wordAddress = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const wordDigits = wordAddress.slice(2)
const wordPad = '0'.repeat(24)
const wordMessage = 'word: expected address'

test('strictAddressWord reads the address in a lowercase, uppercase or checksummed word', () => {
  for (const form of [wordDigits.toLowerCase(), wordDigits.toUpperCase(), wordDigits])
    expect(strictAddressWord('0x' + wordPad + form, wordMessage)).toBe(wordAddress)
})

test.each([
  ['a nonzero first byte', '0x01' + '0'.repeat(22) + wordDigits.toLowerCase()],
  ['a nonzero twelfth byte', '0x' + '0'.repeat(23) + '1' + wordDigits.toLowerCase()],
  ['the zero address', '0x' + '0'.repeat(64)],
  ['a bad checksum', '0x' + wordPad + 'F' + wordDigits.slice(1)],
  ['a digit that is not hex', '0x' + wordPad + 'g' + wordDigits.slice(1).toLowerCase()],
  ['a short word', '0x' + wordPad.slice(2) + wordDigits.toLowerCase()],
  ['a long word', '0x' + wordPad + wordDigits.toLowerCase() + '00'],
  ['a bare address', wordAddress],
  ['no 0x prefix', wordPad + wordDigits.toLowerCase()],
  ['null', null],
  ['undefined', undefined],
  ['a number', 1],
])('strictAddressWord refuses %s with exactly the given message', (_, word) => {
  let error
  try { strictAddressWord(word, wordMessage) } catch (e) { error = e }
  expect(error).toBeInstanceOf(Error)
  expect(error.message).toBe(wordMessage)
})
