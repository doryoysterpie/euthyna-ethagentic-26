import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { stringify } from 'lossless-json'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { decodeFunctionData } from 'viem'
import { parseBundle, parseManifest } from '../dist/src/index.js'
import { parseIntegerJson } from '../dist/src/json.js'
import { orderContext } from '../dist/src/local.js'
import { settlementAbi, vaultAbi } from '../dist/src/abi.js'
import { assertDecoded } from '../scripts/sepolia-check.mjs'

const run = promisify(execFile)
const fixtures = new URL('./fixtures/sepolia/', import.meta.url)
const raw = (name) => readFile(new URL(name, fixtures), 'utf8')
let server, directory, records
const txReads = []
beforeAll(async () => {
  records = await Promise.all(
    ['order1', 'order4'].map(async (order) => ({
      cache: JSON.parse(await raw('cache/' + order + '.json')),
      tx: JSON.parse(await raw('transactions/' + order + '.json')),
    })),
  )
  server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, method, params = [] } = JSON.parse(body)
    let result
    try {
      if (method === 'eth_chainId') result = '0xaa36a7'
      else if (method === 'eth_getTransactionReceipt')
        result = records.find((r) => r.tx.hash === params[0]).cache.receipt
      else if (method === 'eth_getTransactionByHash') {
        txReads.push(params[0])
        result = records.find((r) => r.tx.hash === params[0]).tx
      } else if (method === 'eth_getBlockByNumber')
        result = records.find((r) => r.tx.blockNumber === params[0]).cache.block
      else if (method === 'eth_call') {
        const { cache } = records.find((r) => r.tx.blockNumber === params[1])
        const { functionName, args } = decodeFunctionData({ abi: vaultAbi, data: params[0].data })
        const target = functionName === 'decimals' ? cache.mockUSDC : cache.settlementVault
        if (params[0].to.toLowerCase() !== target.toLowerCase() || (args && args[0] !== cache.orderId))
          throw Error('unknown recorded call')
        result = cache.getters[functionName]
      } else throw Error('unknown recorded method')
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    } catch (err) {
      res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: err.message } }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  directory = await mkdtemp(join(tmpdir(), 'sepolia-check-'))
  await cp(fixtures, directory, { recursive: true })
  await writeFile(join(directory, 'rpc.json'), JSON.stringify(['http://127.0.0.1:' + server.address().port]))
})
afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve))
  if (directory) await rm(directory, { recursive: true, force: true })
})
const check = (dir = directory, options) => run(process.execPath, ['scripts/sepolia-check.mjs', dir], options)
test.each([1, 3])('checks the Sepolia evidence with %i loopback RPC URLs', count => withEvidence(async dir => {
  const base = 'http://127.0.0.1:' + server.address().port
  const urls = Array.from({ length: count }, (_, index) => base + '/rpc/' + (index + 1))
  await writeFile(join(dir, 'rpc.json'), JSON.stringify(urls))
  txReads.length = 0
  const { stdout } = await check(dir)
  expect(stdout.trimEnd().split('\n')).toEqual([
    'order1: PASS/PASS/PASS, fee 4 mUSDC, block 12268105',
    'order4: PASS/PASS/PASS, fee 3 mUSDC, block 12268107',
    'order1-beta-resigned-tamper: PASS/PASS/FAIL ANCHOR_HASH_MISMATCH',
    'rogue-authority-bundle: FAIL/PASS/PASS UNTRUSTED_AUTHORITY',
    'order1 decode: five signed public records only',
    'order4 decode: five signed public records only',
  ])
  expect(txReads).toEqual(records.map((r) => r.tx.hash))
}), 120000)

test('rejects a passing bundle substituted for the tamper sample', async () => {
  const sample = 'order1-beta-resigned-tamper.json'
  await writeFile(join(directory, sample), await raw('order1.json'))
  try {
    await expect(check()).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('expected ANCHOR_HASH_MISMATCH, got PASS/PASS/PASS'),
    })
  } finally {
    await writeFile(join(directory, sample), await raw(sample))
  }
}, 120000)

test('rejects a field name, substituted value or verdict inserted in decoded output', async () => {
  const order = orderContext(parseManifest(await raw('manifest.json')), parseBundle(await raw('order1.json')))
  const { args } = decodeFunctionData({ abi: settlementAbi, data: records[0].tx.input })
  const decoded = JSON.parse(JSON.stringify(args[0], (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
  for (const edit of [
    (d) => {
      d.vendor_id = 'V-123'
    },
    (d) => {
      d.acceptance.message.payoutRecipient = 'V-123'
    },
    (d) => {
      d.result.message.verdictCode = 1
    },
  ]) {
    const changed = structuredClone(decoded)
    edit(changed)
    expect(() => assertDecoded(changed, order)).toThrow('differs from the five signed public records')
  }
})

async function withEvidence(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'sepolia-case-'))
  try {
    await cp(directory, dir, { recursive: true })
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('requires the pinned authority failure in the rogue case', () => withEvidence(async dir => {
  const target = join(dir, 'rogue-authority-bundle.json')
  const tamper = await raw('order1-beta-resigned-tamper.json')
  await writeFile(target, tamper)
  await expect(check(dir)).rejects.toMatchObject({
    code: 1, stderr: 'rogue-authority-bundle: expected UNTRUSTED_AUTHORITY, got PASS/PASS/FAIL\n',
  })
  const bundle = parseBundle(tamper)
  bundle.records.mandate.signature = '0x'
  await writeFile(target, stringify(bundle))
  await expect(check(dir)).rejects.toMatchObject({
    code: 1, stderr: 'rogue-authority-bundle: expected UNTRUSTED_AUTHORITY, got FAIL/PASS/FAIL\n',
  })
}), 120000)

test('requires both local stages to pass in the tamper case', () => withEvidence(async dir => {
  const sample = 'order1-beta-resigned-tamper.json'
  const bundle = parseBundle(await raw(sample))
  bundle.records.mandate.signature = '0x'
  await writeFile(join(dir, sample), stringify(bundle))
  await expect(check(dir)).rejects.toMatchObject({
    code: 1, stderr: 'order1-beta-resigned-tamper: expected ANCHOR_HASH_MISMATCH, got FAIL/PASS/FAIL\n',
  })
}), 120000)

test('rejects a fully verified positive order with the wrong fee', () => withEvidence(async dir => {
  const settlements = JSON.parse(await raw('settlements.json'))
  settlements['order1.json'] = settlements['order4.json']
  await writeFile(join(dir, 'settlements.json'), JSON.stringify(settlements))
  await writeFile(join(dir, 'order1.json'), await raw('order4.json'))
  await expect(check(dir)).rejects.toMatchObject({
    code: 1, stderr: 'order1: expected PASS/PASS/PASS and fee 4, got PASS/PASS/PASS and 3\n',
  })
}), 120000)

test('rejects diagnostic output from a successful decode', () => withEvidence(async dir => {
  const diagnostic = join(dir, 'diagnostic.mjs')
  await writeFile(diagnostic, "if (process.argv[2] === 'decode') console.error('recorded decode diagnostic')\n")
  const env = { ...process.env, NODE_OPTIONS: '--import=' + pathToFileURL(diagnostic).href }
  await expect(check(dir, { env })).rejects.toMatchObject({
    code: 1, stderr: 'order1 decode: unexpected diagnostic output\n',
  })
}), 120000)

test('rejects a manifest for another chain', () => withEvidence(async dir => {
  const manifest = JSON.parse(await raw('manifest.json'))
  manifest.chainId = 31337
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  await expect(check(dir)).rejects.toMatchObject({ code: 1, stderr: 'expected Sepolia chain 11155111\n' })
}))

test.each([0, 4])('rejects an RPC list with %i URLs', count => withEvidence(async dir => {
  const urls = Array(count).fill('http://127.0.0.1:' + server.address().port)
  await writeFile(join(dir, 'rpc.json'), JSON.stringify(urls))
  await expect(check(dir)).rejects.toMatchObject({ code: 1, stderr: 'expected one to three RPC URLs\n' })
}))

function tupleType(field) {
  return field.type === 'tuple' ? '(' + field.components.map(tupleType).join(',') + ')' : field.type
}

function namedValue(field, value) {
  if (field.type === 'tuple') {
    expect(value).toHaveLength(field.components.length)
    return Object.fromEntries(field.components.map((part, index) => [part.name, namedValue(part, value[index])]))
  }
  return field.type === 'uint64' || field.type === 'uint256' ? String(value) : value
}

test('cast and verifyctl agree on every field of both settlement transactions', async () => {
  const contracts = resolve(await realpath('node_modules/@euthyna/shared'), '../../contracts')
  await run('forge', ['build', '--offline', 'src/SettlementVault.sol'], { cwd: contracts })
  const artifact = JSON.parse(await readFile(join(contracts, 'out/SettlementVault.sol/SettlementVault.json')))
  const settle = artifact.abi.find(entry => entry.type === 'function' && entry.name === 'settleOrder')
  const signature = settle.name + '(' + settle.inputs.map(tupleType).join(',') + ')'
  const urls = process.env.SEPOLIA_LIVE === '1'
    ? JSON.parse(await raw('rpc.json'))
    : ['http://127.0.0.1:' + server.address().port]
  for (const { tx } of records) {
    let input, endpoint
    for (const url of urls) {
      try {
        const reply = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionByHash', params: [tx.hash] }),
          signal: AbortSignal.timeout(5000) })
        const { result } = await reply.json()
        if (result?.hash === tx.hash && result.input) {
          input = result.input
          endpoint = url
          break
        }
      } catch { /* Read the transaction from the next endpoint. */ }
    }
    expect(input, tx.hash).toBeTruthy()
    const cast = await run('cast', ['calldata-decode', '--json', signature, input])
    const [envelope] = parseIntegerJson(cast.stdout)
    const cli = await run(process.execPath, ['bin/verifyctl.js', 'decode', '--tx', tx.hash, '--rpc', endpoint])
    expect(parseIntegerJson(cli.stdout), tx.hash).toEqual(namedValue(settle.inputs[0], envelope))
  }
}, 120000)
