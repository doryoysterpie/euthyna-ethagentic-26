import { hashRecord } from '../dist/.build/shared/index.js'
import { expect, test } from 'vitest'
import { verify, statusLines } from '../dist/src/index.js'
import { manifest, bundle, fixture, account, zero, codes } from './fixture.mjs'
const offline = (b = bundle(), m = manifest) => verify(m, b, { mode: 'offline' })

test('verifies the fixture offline and formats base units', async () => {
  const r = await offline()
  expect([r.stage1.status,r.stage2.status,r.stage3.status]).toEqual(['PASS','PASS','UNCONFIRMED'])
  expect(r.fees.agreedFee).toEqual({ baseUnits:'4000000', formatted:'4' })
  expect(statusLines(r)).toContain('Stages 1 and 2: signatures (8 of 8), record links and application-time order: VERIFIED LOCALLY')
})

test('refuses a fieldValueSalt before verification, naming the object and not the key', async () => {
  const b = bundle()
  b.records.result.message.fieldValueSalt = zero
  const error = await offline(b).then(() => undefined, (e) => e)
  expect(error?.message).toBe('result.message: unknown key')
})
test('refuses missing and unknown manifest keys', async () => {
  const m = structuredClone(manifest)
  m.providers.beta.extra = true
  await expect(offline(bundle(), m)).rejects.toThrow('unknown key')
  delete m.providers.beta.extra
  delete m.providers.beta.signer
  await expect(offline(bundle(), m)).rejects.toThrow('missing key')
})
test('checks the pinned domain', async () => {
  const r = await offline(bundle(), { ...manifest, chainId: 1 })
  expect(codes(r.stage1)).toContain('WRONG_DOMAIN domain')
})
test('identifies a malformed signature', async () => {
  const b = bundle()
  b.records.alpha.signature = '0x1234'
  expect(codes((await offline(b)).stage1)).toContain('BAD_SIGNATURE alpha')
})
test('rejects a mandate signed by an unpinned account', async () => {
  const b = bundle()
  b.records.mandate.signature = await account(7).sign({ hash: fixture.expectedDigests.mandate })
  expect(codes((await offline(b)).stage1)).toContain('UNTRUSTED_AUTHORITY mandate')
})
test('reports an edited acceptance signature, fee and receipt link', async () => {
  const b = bundle()
  b.records.acceptance.message.agreedFee++
  const r = await offline(b)
  expect(codes(r.stage1)).toContain('UNTRUSTED_AUTHORITY acceptance')
  expect(codes(r.stage2)).toEqual(expect.arrayContaining(['FEE_MISMATCH acceptance.agreedFee','LINK_MISMATCH receipt.acceptanceHash']))
})
test.each([
  ['edited verdict opening', b => { b.openings.result.verdictCode = 2 }, 'OPENING_MISMATCH result.outcomeCommit'],
  ['edited winning name opening', b => { b.openings.beta.requiredNames[0] = 'vendor_name' }, 'OPENING_MISMATCH beta.requiredFieldsCommit'],
])('identifies the %s', async (_, edit, failure) => {
  const b = bundle()
  edit(b)
  const r = await offline(b)
  expect(r.stage1.status).toBe('PASS')
  expect(codes(r.stage2)).toContain(failure)
})
test.each([
  ['missing winner', b => { b.records.acceptance.message.selectedQuoteHash = zero }, 'NO_SELECTED_QUOTE acceptance.selectedQuoteHash'],
  ['substituted acknowledgement', b => { b.records.deliveryAck.message.ackedAt++ }, 'LINK_MISMATCH receipt.deliveryAckHash'],
  ['substituted losing quote', b => { b.records.alpha.message.fee++ }, 'LINK_MISMATCH acceptance.consideredQuotesRoot'],
  ['disallowed winner fields', b => { b.openings.mandate.allowedNames.pop() }, 'FIELD_NOT_ALLOWED beta.requiredNames'],
  ['fee above cap', b => { b.records.mandate.message.maxFee = 1n }, 'FEE_ABOVE_CAP acceptance.agreedFee'],
  ['unpinned payout', b => { b.records.result.message.payoutRecipient = manifest.buyerAgent }, 'RECIPIENT_MISMATCH result.payoutRecipient'],
  ['invalid verdict', b => { b.openings.result.verdictCode = 3 }, 'BAD_VERDICT openings.result.verdictCode'],
  ['incomplete check', b => { b.records.result.message.checkCompleted = false }, 'CHECK_INCOMPLETE result.checkCompleted'],
  ['late authorization', b => { b.records.mandate.message.expiry = 1n }, 'TIME_ORDER authorizedAt <= expiry'],
])('names the %s failure', async (_,edit,failure) => {
  const b = bundle()
  edit(b)
  expect(codes((await offline(b)).stage2)).toContain(failure)
})

test('selects the alpha slot when its digest is accepted', async () => {
  const b = bundle()
  const m = structuredClone(manifest)
  for (const slots of [b.records, b.openings, m.providers]) {
    const alpha = slots.alpha
    slots.alpha = slots.beta
    slots.beta = alpha
  }
  const r = await offline(b, m)
  expect([r.stage1.status, r.stage2.status]).toEqual(['PASS', 'PASS'])
})

test('the pinned verifying contract participates in the domain check', async () => {
  const report = await offline(bundle(), { ...manifest, settlementVault: manifest.buyerAgent })
  expect(codes(report.stage1)).toEqual(['WRONG_DOMAIN domain'])
})

async function resign(b, key, type, index) {
  b.records[key].signature = await account(index).sign({
    hash: hashRecord(b.domain, type, b.records[key].message),
  })
}

test('a re-signed mandate binds the pinned buyer agent', async () => {
  const b = bundle()
  b.records.mandate.message.buyerAgent = manifest.releaseAuthority
  await resign(b, 'mandate', 'Mandate', 0)
  expect(codes((await offline(b)).stage1)).toEqual(['UNTRUSTED_AUTHORITY mandate.buyerAgent'])
})

test('a re-signed quote binds the pinned provider signer', async () => {
  const b = bundle()
  b.records.alpha.message.providerSigner = manifest.providers.beta.signer
  await resign(b, 'alpha', 'QuoteEnvelope', 3)
  expect(codes((await offline(b)).stage1)).toEqual(['UNTRUSTED_AUTHORITY alpha.providerSigner'])
})

test('a re-signed quote binds the opened field count', async () => {
  const b = bundle()
  b.records.alpha.message.requiredFieldCount++
  await resign(b, 'alpha', 'QuoteEnvelope', 3)
  const report = await offline(b)
  expect(report.stage1.status).toBe('PASS')
  expect(codes(report.stage2)).toContain('OPENING_MISMATCH alpha.requiredFieldCount')
})

test('time ordering reports all available violations without a selected quote', async () => {
  const b = bundle()
  b.records.acceptance.message.selectedQuoteHash = zero
  b.records.releaseRequest.message.requestedAt = b.records.acceptance.message.acceptedAt - 1n
  b.records.deliveryAck.message.ackedAt = b.records.releaseReceipt.message.authorizedAt - 1n
  const failures = codes((await offline(b)).stage2).filter(code => code.startsWith('TIME_ORDER'))
  expect(failures).toEqual(['TIME_ORDER acceptedAt <= requestedAt','TIME_ORDER authorizedAt <= ackedAt'])
})
