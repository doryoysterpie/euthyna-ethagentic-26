import { afterEach, expect, test, vi } from 'vitest'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { stringify } from 'lossless-json'
import { decodeFunctionData, toHex } from 'viem'
import { parseBundle, parseManifest, verify } from '../dist/src/index.js'
import { vaultAbi } from '../dist/src/abi.js'
import { rpcClient } from '../dist/src/chain.js'
import { runCli } from '../dist/src/cli.js'
import { bundle, codes, manifest, zero } from './fixture.mjs'

const cache = JSON.parse(readFileSync(new URL('./fixtures/receipt.json', import.meta.url)))
const tx = cache.receipt.transactionHash
const url = 'http://receipt.test/'
const run = (urls = [url]) => verify(manifest, bundle(), { mode: 'rpc', tx, urls })
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function replayRpc(change = () => undefined, source = cache) {
  let blocks = 0
  const calls = []
  vi.stubGlobal('fetch', async (endpoint, options) => {
    const { id, method, params } = JSON.parse(options.body)
    let key, result
    if (method === 'eth_chainId') result = toHex(source.chainId)
    else if (method === 'eth_getTransactionReceipt') result = source.receipt
    else if (method === 'eth_getBlockByNumber') {
      result = source.block
      blocks++
    } else if (method === 'eth_call') {
      key = decodeFunctionData({ abi: vaultAbi, data: params[0].data }).functionName
      result = source.getters[key]
    } else throw Error('Unexpected RPC method: ' + method)
    const call = { endpoint, method, params, key, blocks }
    calls.push(call)
    return Response.json({ jsonrpc: '2.0', id, ...(change(call) ?? { result }) })
  })
  return calls
}

test('live receipt uses its block for every getter and confirms the same block hash', async () => {
  const calls = replayRpc()
  expect((await run()).stage3.status).toBe('PASS')
  const reads = calls.filter((c) => c.method === 'eth_call')
  expect(reads.map((c) => c.key).sort()).toEqual(Object.keys(cache.getters).sort())
  for (const { key, params } of reads) {
    expect(params[1]).toBe(cache.receipt.blockNumber)
    expect(params[0].to).toBe(key === 'decimals' ? manifest.mockUSDC : manifest.settlementVault)
    const { args } = decodeFunctionData({ abi: vaultAbi, data: params[0].data })
    expect(args ?? []).toEqual(['settledOrders', 'anchoredEvidence'].includes(key) ? [cache.orderId] : [])
  }
  expect(calls.filter((c) => c.method === 'eth_getBlockByNumber').map((c) => c.params)).toEqual(
    Array(2).fill([cache.receipt.blockNumber, false]),
  )
  expect(calls.find((c) => c.method === 'eth_getTransactionReceipt').params).toEqual([tx])
  const { retryCount, timeout } = rpcClient(url).transport
  expect([retryCount, timeout]).toEqual([0, 4500])

})

test('reverted getters fail verification and unavailable getters try the next URL', async () => {
  const backup = url + 'backup'
  replayRpc((c) =>
    c.endpoint === url && c.key === 'paymentToken' ? { error: { code: 3, message: 'execution reverted' } } : undefined,
  )
  expect((await run([url, backup])).stage3.failures).toEqual([{ code: 'GETTER_MISMATCH', subject: 'paymentToken' }])
  const calls = replayRpc((c) => {
    if (c.endpoint === url && c.key === 'paymentToken') throw TypeError('Connection lost')
  })
  expect((await run([url, backup])).stage3.status).toBe('PASS')
  expect(calls.filter((c) => c.method === 'eth_chainId').map((c) => c.endpoint)).toEqual([url, backup])
  replayRpc((c) => (c.method === 'eth_chainId' && c.endpoint === url ? { result: '0x1' } : undefined))
  expect((await run()).stage3).toEqual({
    status: 'FAIL',
    failures: [{ code: 'WRONG_CHAIN', subject: 'chainId' }],
  })
  expect((await run([url, backup])).stage3.status).toBe('PASS')
})

test('CLI saves the exact live receipt or explains why no cache was written', async () => {
  mkdirSync('.build', { recursive: true })
  const dir = mkdtempSync(resolve('.build', 'cli-cache-')),
    captured = []
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    writeFileSync(dir + '/manifest', JSON.stringify(manifest))
    writeFileSync(dir + '/bundle', stringify(bundle()))
    const args = [
      'verify',
      '--manifest',
      dir + '/manifest',
      '--bundle',
      dir + '/bundle',
      '--tx',
      tx,
      '--rpc',
      url,
    ]
    replayRpc()
    expect(
      await runCli([...args, '--save-cache', dir + '/receipt'], (line) => captured.push(JSON.parse(line))),
    ).toBe(0)
    expect(readFileSync(dir + '/receipt', 'utf8')).toBe(JSON.stringify(cache, null, 2) + '\n')
    expect(captured[0].stage3.status).toBe('PASS')
    expect(stderr).not.toHaveBeenCalled()
    expect(await runCli(args, () => {})).toBe(0)
    replayRpc((c) => (c.method === 'eth_getTransactionReceipt' ? { result: null } : undefined))
    expect(await runCli([...args, '--save-cache', dir + '/absent'], () => {})).toBe(1)
    expect(stderr.mock.calls).toEqual([['No receipt cache was written.']])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('three endpoints stop at the first usable receipt or report a full outage', async () => {
  const urls = [url, url + 'second', url + 'third']
  const calls = replayRpc((c) => {
    if (c.endpoint === urls[0]) throw TypeError('Unavailable')
    if (c.endpoint === urls[1] && c.method === 'eth_chainId') return { result: '0x1' }
  })
  expect((await run(urls)).stage3.status).toBe('PASS')
  expect(calls.filter((c) => c.method === 'eth_chainId').map((c) => c.endpoint)).toEqual(urls)
  const first = replayRpc()
  expect((await run(urls)).stage3.status).toBe('PASS')
  expect(new Set(first.map((c) => c.endpoint))).toEqual(new Set([url]))
  replayRpc(() => {
    throw TypeError('Unavailable')
  })
  expect((await run(urls)).stage3).toEqual({
    status: 'UNCONFIRMED',
    failures: [],
    reason: 'Settlement receipt or block reads unavailable',
  })
})

test('receipt playback never emits a new live cache and CLI hash errors identify the transaction', async () => {
  const saved = vi.fn()
  await verify(manifest, bundle(), { mode: 'offline' }, saved)
  await verify(manifest, bundle(), { mode: 'cache', tx, cache }, saved)
  expect(saved).not.toHaveBeenCalled()
  replayRpc((c) => (c.method === 'eth_getTransactionReceipt' ? { result: null } : undefined))
  await verify(manifest, bundle(), { mode: 'rpc', tx, urls: [url] }, saved)
  expect(saved).not.toHaveBeenCalled()
  replayRpc()
  await verify(manifest, bundle(), { mode: 'rpc', tx, urls: [url] }, saved)
  expect(saved).toHaveBeenCalledExactlyOnceWith(cache)
  for (const args of [
    ['decode', '--rpc', url],
    ['verify', '--manifest', 'm', '--bundle', 'b', '--cache', 'c'],
  ]) {
    await expect(runCli([...args, '--tx', 'bad'])).rejects.toThrow('tx: expected bytes32')
  }
})


test.each([[1, 'first'], [2, 're-read']])('block read %i rejects a mismatched %s block and retries', async (position) => {
  const backup = url + 'backup'
  for (const block of [null, { ...cache.block, hash: zero }]) {
    const stub = () => replayRpc(c => c.endpoint === url && c.method === 'eth_getBlockByNumber' && c.blocks === position
      ? { result: block } : undefined)
    stub()
    expect((await run()).stage3).toEqual({ status: 'FAIL', failures: [{ code: 'TX_FAILED', subject: 'receipt.blockHash' }] })
    stub()
    expect((await run([url, backup])).stage3.status).toBe('PASS')
  }
})

test('a missing receipt takes precedence over a wrong chain or a transport outage', async () => {
  const missing = url + 'missing', wrong = url + 'wrong', down = url + 'down'
  for (const endpoints of [[missing, wrong, down], [wrong, down, missing]]) {
    replayRpc(c => {
      if (c.endpoint === down) throw TypeError('Unavailable')
      if (c.endpoint === wrong && c.method === 'eth_chainId') return { result: '0x1' }
      if (c.method === 'eth_getTransactionReceipt') return { result: null }
    })
    expect((await run(endpoints)).stage3).toEqual({ status: 'FAIL', failures: [{ code: 'TX_FAILED', subject: 'receipt' }] })
  }
})

test('a numeric RPC block timestamp retries the receipt on the next endpoint', async () => {
  const backup = url + 'backup'
  const calls = replayRpc(({ endpoint, method }) =>
    endpoint === url && method === 'eth_getBlockByNumber'
      ? { result: { ...cache.block, timestamp: 0 } }
      : undefined,
  )
  expect((await run([url, backup])).stage3.status).toBe('PASS')
  expect(calls.filter(c => c.method === 'eth_getTransactionReceipt').map(c => c.endpoint)).toEqual([url, backup])
})

// An ABI decoder drops the upper 12 bytes of an address word. Each word here keeps the right last 20
// bytes and has one nonzero upper byte, so only the strict word reader refuses it.
const dirty = word => '0x01' + word.slice(4)
const logOf = (c, address) => c.receipt.logs.find(log => log.address.toLowerCase() === address.toLowerCase())
test.each([
  ['Transfer from topic', c => { const l = logOf(c, manifest.mockUSDC); l.topics[1] = dirty(l.topics[1]) }, 'TRANSFER_MISMATCH mockUSDC.Transfer'],
  ['Transfer to topic', c => { const l = logOf(c, manifest.mockUSDC); l.topics[2] = dirty(l.topics[2]) }, 'TRANSFER_MISMATCH mockUSDC.Transfer'],
  ['OrderSettled payoutRecipient', c => {
    const l = logOf(c, manifest.settlementVault)
    l.data = l.data.slice(0, 66) + dirty('0x' + l.data.slice(66, 130)).slice(2) + l.data.slice(130)
  }, 'ANCHOR_HASH_MISMATCH OrderSettled'],
  ...['bankAuthority', 'releaseAuthority', 'paymentToken'].map(key => [
    key + ' getter', c => { c.getters[key] = dirty(c.getters[key]) }, 'GETTER_MISMATCH ' + key,
  ]),
])('a nonzero upper byte in the %s word fails its check, live and in replay', async (_, change, failure) => {
  const source = structuredClone(cache)
  change(source)
  expect(source).not.toEqual(cache)
  replayRpc(undefined, source)
  const live = (await run()).stage3
  const replayed = (await verify(manifest, bundle(), { mode: 'cache', tx, cache: source })).stage3
  for (const stage of [live, replayed]) {
    expect(codes(stage)).toEqual([failure])
    expect(stage.status).toBe('FAIL')
  }
})

const badAddresses = ['0x' + '0'.repeat(40), '0x1234', 'RECEIPT-ADDRESS-MARKER']
test.each([
  ['receipt.from', (c, v) => { c.receipt.from = v }],
  ['log address', (c, v) => { c.receipt.logs.push({ ...c.receipt.logs[0], address: v }) }],
])('a live receipt with a zero or malformed %s never passes, saves no cache and tries the next URL', async (_, set) => {
  const backup = url + 'backup'
  for (const value of badAddresses) {
    const source = structuredClone(cache)
    set(source, value)
    const change = c => c.endpoint === url && c.method === 'eth_getTransactionReceipt' ? { result: source.receipt } : undefined
    const saved = vi.fn()
    replayRpc(change)
    const report = await verify(manifest, bundle(), { mode: 'rpc', tx, urls: [url] }, saved)
    expect(report.stage3, value).toEqual({ status: 'UNCONFIRMED', failures: [], reason: 'Settlement receipt or block reads unavailable' })
    expect(saved).not.toHaveBeenCalled()
    replayRpc(change)
    expect((await run([url, backup])).stage3.status).toBe('PASS')
  }
})

test('receipt.contractAddress may be null or absent, and any other value is read strictly', async () => {
  const stages = async contractAddress => {
    const source = structuredClone(cache)
    if (contractAddress === undefined) delete source.receipt.contractAddress
    else source.receipt.contractAddress = contractAddress
    replayRpc(undefined, source)
    return [(await run()).stage3.status, (await verify(manifest, bundle(), { mode: 'cache', tx, cache: source })).stage3.status]
  }
  for (const value of [null, undefined, manifest.settlementVault, manifest.settlementVault.toLowerCase()])
    expect(await stages(value), String(value)).toEqual(['PASS', 'CACHED'])
  for (const value of [...badAddresses, '', 0, false])
    expect(await stages(value), String(value)).toEqual(['UNCONFIRMED', 'UNCONFIRMED'])
})

test.each([
  ['Sepolia', 'order1', './fixtures/sepolia/'],
  ['Sepolia', 'order4', './fixtures/sepolia/'],
  ['Anvil', 'order1', '../../../apps/web/test/fixtures/anvil/'],
  ['Anvil', 'order4', '../../../apps/web/test/fixtures/anvil/'],
])('the committed %s evidence for %s passes live and in replay, as committed and with lowercase addresses', async (_, name, folder) => {
  const read = file => readFileSync(new URL(folder + file, import.meta.url), 'utf8')
  const pinned = parseManifest(read('manifest.json')), evidence = parseBundle(read(name + '.json'))
  const committed = JSON.parse(read('cache/' + name + '.json'))
  const lower = structuredClone(committed)
  for (const key of ['settlementVault', 'mockUSDC']) lower[key] = lower[key].toLowerCase()
  for (const key of ['to', 'from']) lower.receipt[key] = lower.receipt[key].toLowerCase()
  for (const log of lower.receipt.logs) log.address = log.address.toLowerCase()
  for (const source of [committed, lower]) {
    const hash = source.receipt.transactionHash
    replayRpc(undefined, source)
    expect((await verify(pinned, evidence, { mode: 'rpc', tx: hash, urls: [url] })).stage3).toMatchObject({ status: 'PASS', failures: [] })
    expect((await verify(pinned, evidence, { mode: 'cache', tx: hash, cache: source })).stage3).toMatchObject({ status: 'CACHED', failures: [] })
  }
})
