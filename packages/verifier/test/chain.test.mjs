import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { decodeAbiParameters, encodeAbiParameters, getAddress, parseAbiParameters } from 'viem'
import { stringify } from 'lossless-json'
import { parseBundle, verify } from '../dist/src/index.js'
import { hashRecord, outcomeCommit, recordTypes } from '../dist/.build/shared/index.js'
import { settleFixture, startEmptyAnvil } from './anvil.mjs'
import { runCli } from '../dist/src/cli.js'
import { manifest, bundle, fixture, account, codes, zero } from './fixture.mjs'

let node, dir, cached
const down = 'http://127.0.0.1:1'
function execCli(...args) {
  const p = spawnSync(process.execPath, ['bin/verifyctl.js', ...args], { encoding: 'utf8', timeout: 30000 })
  if (p.error || !p.stdout) throw p.error ?? Error(p.stderr)
  return { status: p.status, output: JSON.parse(p.stdout) }
}
async function cli(...args) {
  let output
  const status = await runCli(args, line => { output = JSON.parse(line) })
  return { status, output }
}
const args = () => ['verify','--manifest',dir+'/manifest.json','--bundle',dir+'/bundle.json','--tx',node.tx]
beforeAll(async () => {
  node = process.env.SETTLEMENT_MUTATION_RPC
    ? { url: process.env.SETTLEMENT_MUTATION_RPC, tx: process.env.SETTLEMENT_MUTATION_TX, stop: async () => {} }
    : await settleFixture()
  mkdirSync('.build', { recursive: true })
  dir = mkdtempSync(resolve('.build/chain-'))
  writeFileSync(dir+'/manifest.json', JSON.stringify(manifest))
  writeFileSync(dir+'/bundle.json', stringify(bundle()))
  if (process.env.SETTLEMENT_MUTATION_CACHE) {
    writeFileSync(dir+'/cache.json', readFileSync(process.env.SETTLEMENT_MUTATION_CACHE))
  } else {
    await cli(...args(),'--rpc',node.url,'--save-cache',dir+'/cache.json')
  }
  cached = JSON.parse(readFileSync(dir+'/cache.json'))
}, 120000)
afterAll(async () => {
  if (node) await node.stop()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test('verifyctl passes a live settlement after RPC failover', async () => {
  const { status, output } = execCli(...args(),'--rpc',down,'--rpc',node.url)
  expect(output.stage3.blockNumber).toBe(BigInt(cached.receipt.blockNumber).toString())
  expect(output.stage3.status).toBe('PASS')
  expect([output.stage1.status,output.stage2.status,status]).toEqual(['PASS','PASS',0])
})
test('an unreachable RPC reports the local verification line', async () => {
  const { status, output } = await cli(...args(),'--rpc',down)
  expect(output.stage3.status).toBe('UNCONFIRMED')
  expect(output.statusLines).toContain('Stages 1 and 2: signatures (8 of 8), record links and application-time order: VERIFIED LOCALLY')
  expect(status).toBe(1)
})
test('verifyctl replays the saved receipt as unsigned cached data', async () => {
  const { status, output } = await cli(...args(),'--cache',dir+'/cache.json')
  expect(output.stage3.status).toBe('CACHED')
  expect(output.statusLines).toContain('Stage 3: anchor, transfer, block-time bounds and vault getters: CHAIN CONFIRMATION CACHED (block '+ BigInt(cached.block.number) +')')
  expect(output.statusLines.join(' ')).toContain('No block time or anchor was independently confirmed in this session.')
  expect(status).toBe(1)
})
test('decode prints five signed records with no invoice names, values or verdict', async () => {
  const { output, status } = await cli('decode','--tx',node.tx,'--rpc',node.url)
  expect(status).toBe(0)
  const records = { mandate:'Mandate', winningQuote:'QuoteEnvelope', acceptance:'OrderAcceptance', releaseReceipt:'ReleaseReceipt', result:'VerificationResult' }
  expect(Object.keys(output).sort()).toEqual(Object.keys(records).sort())
  for (const [key,type] of Object.entries(records)) {
    const orig = fixture.records[key === 'winningQuote' ? 'beta' : key]
    const message = Object.fromEntries(recordTypes[type].map(f => [f.name,
      f.type === 'uint64' || f.type === 'uint256' ? String(orig.message[f.name]) : orig.message[f.name]]))
    expect(output[key]).toEqual({ signature: orig.signature, message })
  }
  const serialized = JSON.stringify(output)
  for (const name of Object.keys(fixture.invoice)) expect(serialized).not.toContain(name)
  for (const value of Object.values(fixture.invoice).flat()) {
    for (const s of typeof value === 'object' ? Object.values(value) : [value])
      if (typeof s === 'string') expect(serialized).not.toContain(s)
  }
  expect(serialized).not.toMatch(/verdict|MATCH/i)
})
test('a freshly signed changed verdict fails only the live anchor', async () => {
  const b = bundle(), o = b.openings.result
  o.verdictCode = 2
  o.resultOutcomeSalt = '0x' + '42'.repeat(32)
  const signed = b.records.result
  signed.message.outcomeCommit = outcomeCommit(signed.message.orderId,o.resultOutcomeSalt,2)
  signed.signature = await account(4).sign({ hash: hashRecord(b.domain,'VerificationResult',signed.message) })
  const r = await verify(manifest,b,{ mode:'rpc',tx:node.tx,urls:[node.url] })
  expect([r.stage1.status,r.stage2.status]).toEqual(['PASS','PASS'])
  expect(codes(r.stage3)).toEqual(['ANCHOR_HASH_MISMATCH OrderSettled','ANCHOR_HASH_MISMATCH anchoredEvidence'])
})
test('detects a different vault in the live receipt', async () => {
  const r = await verify({ ...manifest, settlementVault: manifest.buyerAgent },bundle(),{ mode:'rpc',tx:node.tx,urls:[node.url] })
  expect(codes(r.stage3)).toContain('WRONG_VAULT receipt.to')
})
test('checks the RPC chain ID', async () => {
  const r = await verify({ ...manifest, chainId: 1 },bundle(),{ mode:'rpc',tx:node.tx,urls:[node.url] })
  expect(codes(r.stage3)).toContain('WRONG_CHAIN chainId')
})
test.each([
  ['failed transaction', c => { c.receipt.status = '0x0' }, 'TX_FAILED receipt'],
  ['missing transfer', c => { c.receipt.logs = c.receipt.logs.filter(l => l.address.toLowerCase() !== manifest.mockUSDC.toLowerCase()) }, 'TRANSFER_MISMATCH mockUSDC.Transfer'],
  ['unsettled mapping', c => { c.getters.settledOrders = zero }, 'NOT_SETTLED settledOrders'],
  ['block outside mandate', c => { c.block.timestamp = '0x1' }, 'BLOCK_TIME_OUT_OF_BOUNDS block.timestamp'],
  ['incorrect token decimals', c => { c.getters.decimals = zero }, 'GETTER_MISMATCH decimals'],
])('checks the %s during replay', async (_,edit,failure) => {
  const cache = structuredClone(cached)
  edit(cache)
  const r = await verify(manifest,bundle(),{ mode:'cache',tx:node.tx,cache })
  expect(codes(r.stage3)).toContain(failure)
  expect(r.stage3.status).toBe('FAIL')
})

test('checks the live anchor even when a signature fails', async () => {
  const b = bundle()
  b.records.mandate.signature = '0x'
  const r = await verify(manifest, b, { mode: 'rpc', tx: node.tx, urls: [node.url] })
  expect([r.stage1.status, r.stage2.status, r.stage3.status]).toEqual(['FAIL', 'PASS', 'PASS'])
})

test('preserves a fee above 2^53 through parsing, digest and report', async () => {
  const b = bundle()
  const acceptance = b.records.acceptance
  acceptance.message.agreedFee = 9007199254740993n
  acceptance.message.acceptedAt = 9007199254740995n
  const expectedDigest = '0x17f76f35ca4b0ef60879b56ad7ee6ce82fff7f9f192b470c978bc3cb771c5c87'
  acceptance.signature = await account(2).sign({ hash: expectedDigest })
  const source = stringify(b)
  expect(source).toContain('"agreedFee":9007199254740993')
  expect(source).toContain('"acceptedAt":9007199254740995')
  const path = dir + '/large-fee.json'
  writeFileSync(path, source)
  const { output } = await cli('verify', '--manifest', dir + '/manifest.json', '--bundle', path, '--offline')
  const parsed = parseBundle(source)
  expect(parsed.records.acceptance.message.agreedFee).toBe(9007199254740993n)
  expect(parsed.records.acceptance.message.acceptedAt).toBe(9007199254740995n)
  expect(hashRecord(parsed.domain, 'OrderAcceptance', parsed.records.acceptance.message)).toBe(expectedDigest)
  expect(output.stage1.status).toBe('PASS')
  expect(output.fees.agreedFee).toEqual({ baseUnits: '9007199254740993', formatted: '9007199254.740993' })
})

test('an answering chain rejects a missing transaction receipt', async () => {
  const r = await verify(manifest, bundle(), { mode: 'rpc', urls: [node.url], tx: zero })
  expect(r.stage3).toEqual({ status: 'FAIL', failures: [{ code: 'TX_FAILED', subject: 'receipt' }] })
})

const eventData = parseAbiParameters('bytes32, address, uint256')
function receiptLog(cache, address) {
  const log = cache.receipt.logs.find(entry => entry.address.toLowerCase() === address.toLowerCase())
  expect(log).toBeDefined()
  return log
}
test.each([
  ['Transfer to', c => { receiptLog(c, manifest.mockUSDC).topics[2] = zero }, 'TRANSFER_MISMATCH mockUSDC.Transfer'],
  ['Transfer value', c => { receiptLog(c, manifest.mockUSDC).data = zero }, 'TRANSFER_MISMATCH mockUSDC.Transfer'],
  ['Transfer from', c => { receiptLog(c, manifest.mockUSDC).topics[1] = zero }, 'TRANSFER_MISMATCH mockUSDC.Transfer'],
  ['OrderSettled payoutRecipient', c => {
    const log = receiptLog(c, manifest.settlementVault)
    const [hash, , fee] = decodeAbiParameters(eventData, log.data)
    log.data = encodeAbiParameters(eventData, [hash, manifest.bankAuthority, fee])
  }, 'ANCHOR_HASH_MISMATCH OrderSettled'],
  ['OrderSettled agreedFee', c => {
    const log = receiptLog(c, manifest.settlementVault)
    const [hash, payout, fee] = decodeAbiParameters(eventData, log.data)
    log.data = encodeAbiParameters(eventData, [hash, payout, fee + 1n])
  }, 'ANCHOR_HASH_MISMATCH OrderSettled'],
  ...['bankAuthority','releaseAuthority','paymentToken'].map(key => [
    key, c => { c.getters[key] = zero }, 'GETTER_MISMATCH ' + key,
  ]),
])('replay checks the pinned %s', async (_, change, failure) => {
  const cache = structuredClone(cached)
  change(cache)
  const r = await verify(manifest, bundle(), { mode: 'cache', tx: node.tx, cache })
  expect(codes(r.stage3)).toEqual([failure])
  expect(r.stage3.status).toBe('FAIL')
})

// Every address in a receipt cache is read by the one strict reader before the replay: the vault and
// token the cache names, the receipt's to and from, and each log's address. A bad mixed-case checksum,
// the zero address or a value that is not an address makes the cache invalid (Stage 3 UNCONFIRMED),
// through verify and through the CLI; the same address written all upper case replays as CACHED.
const ZERO_ADDRESS = '0x' + '0'.repeat(40)
const CACHE_MARKER = 'CACHE-ADDRESS-MARKER-5e1'
function badChecksum(address) {
  const c = getAddress(address)
  const i = [...c].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch))
  return c.slice(0, i) + (c[i] === c[i].toLowerCase() ? c[i].toUpperCase() : c[i].toLowerCase()) + c.slice(i + 1)
}
const upper = address => '0x' + address.slice(2).toUpperCase()
function cacheSlots() {
  return [
    ['settlementVault', c => c.settlementVault, (c, v) => { c.settlementVault = v }],
    ['mockUSDC', c => c.mockUSDC, (c, v) => { c.mockUSDC = v }],
    ['receipt.to', c => c.receipt.to, (c, v) => { c.receipt.to = v }],
    ['receipt.from', c => c.receipt.from, (c, v) => { c.receipt.from = v }],
    ...cached.receipt.logs.map((_, i) => ['receipt.logs[' + i + '].address', c => c.receipt.logs[i].address, (c, v) => { c.receipt.logs[i].address = v }]),
  ]
}
const invalidCache = { status: 'UNCONFIRMED', failures: [], reason: 'Invalid receipt cache' }
test('a receipt cache with any address slot malformed (bad checksum, zero, not an address) is invalid, through verify and the CLI', async () => {
  const slots = cacheSlots()
  expect(cached.receipt.logs.length).toBeGreaterThanOrEqual(2)
  let cases = 0
  for (const [slot, get, set] of slots) {
    for (const [form, value] of [['bad checksum', c => badChecksum(get(c))], ['zero', () => ZERO_ADDRESS], ['marker', () => CACHE_MARKER]]) {
      const cache = structuredClone(cached)
      set(cache, value(cache))
      const r = await verify(manifest, bundle(), { mode: 'cache', tx: node.tx, cache })
      expect(r.stage3, slot + ' as ' + form).toEqual(invalidCache)
      const path = dir + '/bad-cache.json'
      writeFileSync(path, JSON.stringify(cache))
      const { status, output } = await cli(...args(), '--cache', path)
      expect(output.stage3, 'CLI: ' + slot + ' as ' + form).toEqual(invalidCache)
      expect(status).toBe(1)
      cases += 1
    }
  }
  expect(cases).toBe(slots.length * 3)
})
test('a receipt cache with each address slot written all upper case replays as CACHED', async () => {
  for (const [slot, get, set] of cacheSlots()) {
    const cache = structuredClone(cached)
    set(cache, upper(get(cache)))
    const r = await verify(manifest, bundle(), { mode: 'cache', tx: node.tx, cache })
    expect(r.stage3.status, slot).toBe('CACHED')
  }
})

test('CLI validates every RPC scheme before loading evidence', () => {
  const result = spawnSync(process.execPath, ['bin/verifyctl.js', 'verify', '--manifest',dir+'/absent',
    '--bundle',dir+'/bundle.json','--rpc',node.url,'--rpc','file:///invalid','--tx',node.tx],
    { encoding:'utf8', timeout:30000 })
  expect(result.status).toBe(2)
  expect(result.stderr.trim()).toBe('Expected an HTTP RPC URL')
  expect(result.stdout).toBe('')
})

test('CLI reports when no receipt cache was written', () => {
  const path = dir + '/missing-receipt.json'
  const result = spawnSync(process.execPath, ['bin/verifyctl.js', ...args(), '--rpc',down,'--save-cache',path],
    { encoding:'utf8', timeout:30000 })
  expect(result.status).toBe(1)
  expect(result.stderr.trim()).toBe('No receipt cache was written.')
  expect(JSON.parse(result.stdout).stage3.status).toBe('UNCONFIRMED')
  expect(existsSync(path)).toBe(false)
})

test('replay requires the settlement transaction in the cached block', async () => {
  const cache = structuredClone(cached)
  expect(cache.block.transactions).toContain(node.tx)
  cache.block.transactions = cache.block.transactions.filter(hash => hash !== node.tx)
  const report = await verify(manifest, bundle(), { mode: 'cache', tx: node.tx, cache })
  expect(report.stage3.status).toBe('FAIL')
  expect(codes(report.stage3)).toEqual(['TX_FAILED receipt.blockHash'])
})

test('an empty same-chain Anvil falls through to the settled Anvil', async () => {
  const empty = await startEmptyAnvil()
  try {
    expect(await empty.client.getChainId()).toBe(manifest.chainId)
    expect(await empty.client.request({ method: 'eth_getTransactionReceipt', params: [node.tx] })).toBeNull()
    const report = await verify(manifest, bundle(), { mode: 'rpc', tx: node.tx, urls: [empty.url, node.url] })
    expect(report.stage3.status).toBe('PASS')
  } finally { await empty.stop() }
})
