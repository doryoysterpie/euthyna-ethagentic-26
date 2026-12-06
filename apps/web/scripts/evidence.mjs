import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { parse } from 'lossless-json'
import { getContractAddress, toHex } from 'viem'
import { parseBundle } from '../.build/verifier/dist/src/index.js'
import {
  hashRecord,
  recordTypes,
  recordCommitment,
  invoiceFields,
  commitFieldSet,
  outcomeCommit,
  deliveryId,
  consideredQuotesRoot,
} from '../.build/verifier/dist/.build/shared/index.js'
import { startAnvil } from './anvil.mjs'

const testDirectory = process.env.AUDITOR_TEST_SEPOLIA_DIR
const root = (testDirectory || process.env.AUDITOR_TEST_ANVIL_DIR || 'test/fixtures/anvil') + '/'
const fixture = parse(readFileSync('../../packages/shared/fixtures/order-fixture.json', 'utf8'), null, BigInt)
const { accounts: a, records, openings, domain, decisionRationale } = fixture
const first = parseBundle({ records, openings, domain, decisionRationale })
if (testDirectory) first.domain.chainId = 11155111
const manifest = {
  chainId: first.domain.chainId,
  settlementVault: domain.verifyingContract,
  mockUSDC: getContractAddress({ from: a.bankAuthority, nonce: 1n }),
  paymentTokenDecimals: 6,
  bankAuthority: a.bankAuthority,
  releaseAuthority: a.releaseAuthority,
  buyerAgent: a.buyerAgent,
  providers: {
    alpha: { signer: a.alphaSigner, payoutRecipient: a.alphaPayout },
    beta: { signer: a.betaSigner, payoutRecipient: a.betaPayout },
  },
}
const fresh = () => toHex(randomBytes(32))
// A bundle's fees and times are bigints here and decimal strings in JSON; its uint8 fields are numbers.
function save(file, value) {
  writeFileSync(root + file, JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n')
}
const node = await startAnvil(manifest)
try {
  const sign = async (b, key, primaryType, account) => {
    const signed = b.records[key]
    signed.signature = await node.wallet.signTypedData({
      account,
      domain: b.domain,
      types: recordTypes,
      primaryType,
      message: signed.message,
    })
    return hashRecord(b.domain, primaryType, signed.message)
  }
  const fourth = structuredClone(first),
    id = fresh(),
    r = fourth.records,
    o = fourth.openings
  for (const signed of Object.values(r)) signed.message.orderId = id
  const invoice = { ...fixture.invoice, po_number: 'PO-7020' }
  invoice.line_items = invoice.line_items.map((item) => ({ ...item, quantity: Number(item.quantity) }))
  const commitment = recordCommitment(id, invoice, Object.fromEntries(invoiceFields.map((f) => [f, fresh()])))
  o.mandate.mandatePolicySalt = fresh()
  r.mandate.message.allowedFieldsCommit = commitFieldSet(o.mandate.mandatePolicySalt, o.mandate.allowedNames)
  r.mandate.message.recordCommitment = commitment
  for (const key of ['alpha', 'beta']) {
    o[key].quoteFieldsSalt = fresh()
    r[key].message.requiredFieldsCommit = commitFieldSet(o[key].quoteFieldsSalt, o[key].requiredNames)
  }
  o.result.verdictCode = 2
  o.result.resultOutcomeSalt = fresh()
  async function signOrder(bundle) {
    const r = bundle.records,
      o = bundle.openings,
      id = r.mandate.message.orderId
    const mandateHash = await sign(bundle, 'mandate', 'Mandate', a.bankAuthority)
    const quotes = {}
    for (const key of ['alpha', 'beta']) {
      r[key].message.mandateHash = mandateHash
      quotes[key] = await sign(bundle, key, 'QuoteEnvelope', manifest.providers[key].signer)
    }
    Object.assign(r.acceptance.message, {
      mandateHash,
      selectedQuoteHash: quotes.beta,
      consideredQuotesRoot: consideredQuotesRoot(Object.values(quotes)),
    })
    const acceptanceHash = await sign(bundle, 'acceptance', 'OrderAcceptance', a.buyerAgent)
    const releasedFieldsCommit = r.beta.message.requiredFieldsCommit
    Object.assign(r.releaseRequest.message, { acceptanceHash, requestedFieldsCommit: releasedFieldsCommit })
    const releaseRequestHash = await sign(bundle, 'releaseRequest', 'ReleaseRequest', a.buyerAgent)
    const delivery = deliveryId(id, releaseRequestHash)
    Object.assign(r.deliveryAck.message, {
      deliveryId: delivery,
      releaseRequestHash,
      releasedFieldsCommit,
      recordCommitment: r.mandate.message.recordCommitment,
    })
    const deliveryAckHash = await sign(bundle, 'deliveryAck', 'DeliveryAck', a.betaSigner)
    Object.assign(r.releaseReceipt.message, {
      acceptanceHash,
      deliveryId: delivery,
      releaseRequestHash,
      releasedFieldsCommit,
      deliveryAckHash,
    })
    r.result.message.releaseReceiptHash = await sign(
      bundle,
      'releaseReceipt',
      'ReleaseReceipt',
      a.releaseAuthority,
    )
    r.result.message.outcomeCommit = outcomeCommit(id, o.result.resultOutcomeSalt, o.result.verdictCode)
    await sign(bundle, 'result', 'VerificationResult', a.betaSigner)
  }
  if (testDirectory) await signOrder(first)
  await signOrder(fourth)

  const tamper = structuredClone(first)
  tamper.openings.result.verdictCode = 2
  tamper.openings.result.resultOutcomeSalt = fresh()
  tamper.records.result.message.outcomeCommit = outcomeCommit(
    tamper.records.result.message.orderId,
    tamper.openings.result.resultOutcomeSalt,
    2,
  )
  await sign(tamper, 'result', 'VerificationResult', a.betaSigner)
  const rogue = structuredClone(first)
  const localAccounts = await node.wallet.getAddresses()
  await sign(rogue, 'mandate', 'Mandate', localAccounts[7])

  mkdirSync(root + 'cache', { recursive: true })
  save('manifest.json', manifest)
  save('rpc.json', [testDirectory ? 'https://auditor-rpc.test/' : 'http://127.0.0.1:18549'])
  save('order1-beta-resigned-tamper.json', tamper)
  save('rogue-authority-bundle.json', rogue)
  const settlements = {}
  for (const [key, bundle] of [
    ['order1', first],
    ['order4', fourth],
  ]) {
    const name = key + '.json',
      tx = await node.settle(bundle)
    save(name, bundle)
    settlements[name] = tx
    execFileSync(
      process.execPath,
      [
        '.build/verifier/bin/verifyctl.js',
        'verify',
        '--manifest',
        root + 'manifest.json',
        '--bundle',
        root + name,
        '--tx',
        tx,
        '--rpc',
        node.url,
        '--save-cache',
        root + 'cache/' + name,
      ],
      { stdio: 'pipe' },
    )
  }
  save('settlements.json', settlements)
  console.log('Settled two orders and saved both verified receipts.')
} finally {
  await node.stop()
}
