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

test('refuses a fieldValueSalt before verification', async () => {
  const b = bundle()
  b.records.result.message.fieldValueSalt = zero
  await expect(offline(b)).rejects.toThrow('result.message.fieldValueSalt: unknown key')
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
