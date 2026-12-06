import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { formatUnits, getAddress, toHex } from 'viem'
import fc from 'fast-check'
import { parseManifest, parseBundle, statusLines, verify } from '../dist/src/index.js'
import { parseIntegerJson } from '../dist/src/json.js'
import { types } from '../dist/src/input.js'
import { recordTypes } from '../dist/.build/shared/index.js'
import { runCli } from '../dist/src/cli.js'
import { chainStage, rpcClient } from '../dist/src/chain.js'
import { orderContext, feeReport, links, signatures } from '../dist/src/local.js'
import { checked } from '../dist/src/report.js'
import { bundle, codes, manifest, wire, zero } from './fixture.mjs'

const cached = JSON.parse(readFileSync(new URL('./fixtures/receipt.json', import.meta.url)))
const order = () => orderContext(manifest, bundle())
const replay = (cache, o = order()) =>
  chainStage(o, { mode: 'cache', tx: cached.receipt.transactionHash, cache })

test('decimal and exponent tokens preserve integral values and refuse fractional remainders', () => {
  fc.assert(
    fc.property(
      fc.bigInt({ min: -9999999999999999999999n, max: 9999999999999999999999n }),
      fc.integer({ min: 1, max: 12 }),
      (n, places) => {
        for (const sep of ['e', 'E']) {
          expect(parseIntegerJson((n === 0n ? '0' : n + '0'.repeat(places)) + sep + '-' + places)).toBe(n)
          expect(parseIntegerJson(n + '.0' + sep + places)).toBe(n * 10n ** BigInt(places))
        }
        expect(parseIntegerJson(n + '.000')).toBe(n)
        expect(() => parseIntegerJson(n + '.1')).toThrow('Expected integer JSON value')
      },
    ),
  )
  expect(parseIntegerJson('1e77')).toBe(10n ** 77n)
  expect(parseIntegerJson('0.0e1000')).toBe(0n)
  expect(() => parseIntegerJson('1e78')).toThrow('JSON integer exceeds uint256')
  expect(() => parseIntegerJson('1e-1000')).toThrow('Expected integer JSON value')
})

test('input errors identify invalid shapes, values and paths', () => {
  for (const value of [null, false, [], 42])
    expect(() => parseManifest(value)).toThrow('manifest: expected object')
  for (const [path, bad, detail] of [
    ['decisionRationale', null, 'decisionRationale: expected string'],
    ['domain.name', 'Other', 'domain: invalid name or version'],
    ['domain.version', '2', 'domain: invalid name or version'],
    ['records.result.message.checkCompleted', 1, 'result.checkCompleted: expected boolean'],
    ['records.result.message.orderId', 17, 'result.orderId: expected bytes32'],
    ['records.mandate.message.buyerAgent', false, 'mandate.buyerAgent: expected address'],
    [
      'records.mandate.message.maxFee',
      3,
      'mandate.maxFee: expected bigint or decimal string, or pass the original JSON text',
    ],
    [
      'records.mandate.message.expiry',
      '01',
      'mandate.expiry: expected bigint or decimal string, or pass the original JSON text',
    ],
    ['records.acceptance.message.agreedFee', -1n, 'acceptance.agreedFee: integer out of range'],
    ['openings.alpha.requiredNames', ['unknown'], 'openings.alpha: invalid field names'],
    ['openings.mandate.allowedNames', null, 'allowedNames: invalid field names'],
  ]) {
    const input = bundle(),
      keys = path.split('.'),
      last = keys.pop()
    keys.reduce((o, k) => o[k], input)[last] = bad
    expect(() => parseBundle(input)).toThrow(detail)
  }
  const b = bundle()
  b.records.alpha.signature = Uint8Array.of(0x0f, 0xef)
  b.records.mandate.message.orderId = '0x' + 'AB'.repeat(32)
  const parsed = parseBundle(b)
  expect(parsed.records.alpha.signature).toBe('0x0fef')
  expect(parsed.records.mandate.message.orderId).toBe('0x' + 'ab'.repeat(32))
})

// Every address in the bundle is read by the one strict reader the manifest uses: the domain's
// verifying contract and each record's address fields refuse a bad mixed-case checksum, zero and the
// other malformed forms, and accept the all-uppercase form of a valid address, which Stages 1 and 2
// then read exactly as the checksummed form.
const BUNDLE_ADDRESSES = [
  ['domain.verifyingContract', 'domain.verifyingContract'],
  ['records.mandate.message.buyerAgent', 'mandate.buyerAgent'],
  ['records.alpha.message.providerSigner', 'alpha.providerSigner'],
  ['records.alpha.message.payoutRecipient', 'alpha.payoutRecipient'],
  ['records.beta.message.providerSigner', 'beta.providerSigner'],
  ['records.beta.message.payoutRecipient', 'beta.payoutRecipient'],
  ['records.acceptance.message.payoutRecipient', 'acceptance.payoutRecipient'],
  ['records.result.message.payoutRecipient', 'result.payoutRecipient'],
]
const at = (input, path) => { const keys = path.split('.'), last = keys.pop(); return [keys.reduce((o, k) => o[k], input), last] }
const badChecksum = value => {
  const checksummed = getAddress(value), i = [...checksummed].findIndex((c, j) => j > 1 && /[a-fA-F]/.test(c))
  const c = checksummed[i]
  return checksummed.slice(0, i) + (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()) + checksummed.slice(i + 1)
}
test('every bundle address refuses a bad checksum, zero and malformed hex, and accepts the all-uppercase form', async () => {
  let refused = 0
  for (const [path, label] of BUNDLE_ADDRESSES) {
    const [holder, key] = at(bundle(), path)
    const valid = holder[key]
    for (const bad of [badChecksum(valid), '0x' + '0'.repeat(40), '0x1', '0x' + 'a'.repeat(39), '0x' + 'a'.repeat(41), 'NOT-AN-ADDRESS']) {
      const input = bundle(), [o, k] = at(input, path)
      o[k] = bad
      expect(() => parseBundle(input), path + ' as ' + bad).toThrow(label + ': expected address')
      await expect(verify(manifest, input, { mode: 'rpc', tx: zero, urls: ['http://127.0.0.1:9'] })).rejects.toThrow(label + ': expected address')
      refused += 1
    }
    const input = bundle(), [o, k] = at(input, path)
    o[k] = '0x' + valid.slice(2).toUpperCase()
    const [p, pk] = at(parseBundle(input), path.replace(/^records\.(\w+)\.message\./, 'records.$1.message.'))
    expect(p[pk]).toBe(getAddress(valid))
  }
  expect(refused).toBe(48)
  const upper = bundle()
  upper.domain.verifyingContract = '0x' + upper.domain.verifyingContract.slice(2).toUpperCase()
  const order = orderContext(parseManifest(manifest), parseBundle(upper))
  expect(codes(await signatures(order))).toEqual([])
  expect(codes(links(order))).toEqual([])
})

// Order 1 selects beta and Order 4 alpha, so each slot is read once as the winning quote and once as
// the losing one. verifyctl itself is run, on the committed Sepolia bundles and receipt caches.
test('verifyctl refuses a requiredFieldCount given as text in the winning or the losing quote, and passes the committed order1 and order4 bundles', () => {
  const file = path => fileURLToPath(new URL(path, import.meta.url))
  const sepolia = path => file('./fixtures/sepolia/' + path)
  const settlements = JSON.parse(readFileSync(sepolia('settlements.json'), 'utf8'))
  const dir = mkdtempSync(join(tmpdir(), 'verifyctl-'))
  const run = (order, path) => spawnSync(process.execPath, [file('../bin/verifyctl.js'), 'verify', '--manifest', sepolia('manifest.json'),
    '--bundle', path, '--cache', sepolia('cache/' + order), '--tx', settlements[order]], { encoding: 'utf8' })
  try {
    for (const order of ['order1.json', 'order4.json']) {
      const source = readFileSync(sepolia(order), 'utf8')
      const valid = run(order, sepolia(order))
      // A cached receipt is never a chain confirmation, so a valid bundle exits 1 here with Stage 3 CACHED.
      expect([valid.status, valid.stderr], order).toEqual([1, ''])
      const report = JSON.parse(valid.stdout)
      expect([report.stage1, report.stage2, report.stage3].map(s => [s.status, s.failures]), order).toEqual([['PASS', []], ['PASS', []], ['CACHED', []]])
      expect(parseBundle(JSON.parse(source)), order + ' as a parsed object').toEqual(parseBundle(source))
      for (const quote of ['alpha', 'beta']) {
        const changed = JSON.parse(source), message = changed.records[quote].message
        message.requiredFieldCount = String(message.requiredFieldCount)
        const path = join(dir, 'bundle.json'), refusal = quote + '.requiredFieldCount: expected number, not text'
        writeFileSync(path, JSON.stringify(changed))
        const refused = run(order, path)
        expect([refused.status, refused.stdout, refused.stderr], order + ' ' + quote).toEqual([2, '', refusal + '\n'])
        expect(() => parseBundle(changed), order + ' ' + quote + ' as a parsed object').toThrow(refusal)
      }
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
  // Chain IDs are read as before: a decimal string is accepted.
  expect(parseManifest({ ...manifest, chainId: String(manifest.chainId) }).chainId).toBe(manifest.chainId)
}, 60000)

// The same rule as the services' record reader: these three are plain decimal text and nothing else in text.
test("every numeric field of a losing quote refuses text its type does not take, in verifyctl's JSON text and as a parsed object", () => {
  const sepolia = path => readFileSync(new URL('./fixtures/sepolia/' + path, import.meta.url), 'utf8')
  for (const [order, losing] of [['order1.json', 'alpha'], ['order4.json', 'beta']]) {
    const source = sepolia(order), refuses = (field, value, detail) => {
      const changed = JSON.parse(source)
      changed.records[losing].message[field] = value
      for (const input of [JSON.stringify(changed), changed])
        expect(() => parseBundle(input), [order, losing, field, JSON.stringify(value)].join(' ')).toThrow(losing + '.' + field + ': expected ' + detail)
    }
    expect(parseBundle(source).records[losing].message.fee).toBeTypeOf('bigint')
    for (const field of ['fee', 'quotedAt', 'quoteExpiry'])
      for (const value of ['two', '0x10', '1.5', ' 5', '05', '']) refuses(field, value, 'bigint or decimal string')
    for (const value of ['two', '0x10', '1.5', ' 5', '05', '', '2', '9']) refuses('requiredFieldCount', value, 'number, not text')
  }
})

// The bundle's number rule: every integer wider than 32 bits is a canonical decimal string in JSON, since
// a JSON number loses precision above 2^53, and every uint8 is a JSON number.
const WIDE = [
  'mandate.maxFee',
  'mandate.issuedAt',
  'mandate.expiry',
  'alpha.fee',
  'alpha.quotedAt',
  'alpha.quoteExpiry',
  'beta.fee',
  'beta.quotedAt',
  'beta.quoteExpiry',
  'acceptance.agreedFee',
  'acceptance.acceptedAt',
  'releaseRequest.requestedAt',
  'deliveryAck.ackedAt',
  'releaseReceipt.authorizedAt',
  'releaseReceipt.releasedAt',
  'result.invoicedFee',
  'result.completedAt',
]
const WIDE_FIELDS = Object.entries(types).flatMap(([record, type]) =>
  recordTypes[type].filter(f => f.type === 'uint64' || f.type === 'uint256').map(f => [record, f.name]))
test('every uint64 and uint256 of the eight signed records is refused as a JSON number, by record, field and reason, and read as a decimal string', () => {
  expect(WIDE_FIELDS.map(f => f.join('.'))).toEqual(WIDE)
  for (const [record, field] of WIDE_FIELDS) {
    const path = record + '.' + field, input = bundle(), message = input.records[record].message, value = message[field]
    expect(parseBundle(wire(input)).records[record].message[field], path + ' as a decimal string').toBe(value)
    expect(parseBundle(input).records[record].message[field], path + ' as a bigint in an object').toBe(value)
    message[field] = 'TOKEN'
    const source = wire(input)
    for (const token of [String(value), '0', '-1', '1.5', '1e3', '1e78', '9007199254740993'])
      expect(() => parseBundle(source.replace('"TOKEN"', token)), path + ' as ' + token).toThrow(path + ': expected decimal string, not a JSON number')
    for (const text of ['+1', '-1', '01', ' 1', '1 ', '1.0', '1e3', '0x1', ''])
      expect(() => parseBundle(source.replace('TOKEN', text)), path + ' as text ' + text).toThrow(path + ': expected bigint or decimal string')
    message[field] = Number(value)
    expect(() => parseBundle(input), path + ' as a JavaScript number').toThrow(path + ': expected bigint or decimal string')
  }
})

test('verdictCode is refused as text, by field and reason, and read as a JSON number', () => {
  const input = bundle(), result = input.openings.result, code = result.verdictCode
  expect(parseBundle(wire(input)).openings.result.verdictCode).toBe(code)
  for (const text of [String(code), '0', '01', '']) {
    result.verdictCode = text
    for (const form of [input, wire(input)]) expect(() => parseBundle(form), JSON.stringify(text)).toThrow('verdictCode: expected number, not text')
  }
  result.verdictCode = 'TOKEN'
  const source = wire(input)
  for (const token of ['1.5', '1e78']) expect(() => parseBundle(source.replace('"TOKEN"', token)), token).toThrow('verdictCode: expected integer number')
  expect(() => parseBundle(source.replace('"TOKEN"', '256'))).toThrow('verdictCode: integer out of range')
})

test('verifyctl exits 2 and names the field and the reason for a wide field as a JSON number and for verdictCode as text', () => {
  const file = path => fileURLToPath(new URL(path, import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'verifyctl-')), path = join(dir, 'bundle.json')
  const source = readFileSync(file('./fixtures/sepolia/order1.json'), 'utf8')
  const refuses = (change, refusal) => {
    const changed = JSON.parse(source)
    change(changed)
    writeFileSync(path, JSON.stringify(changed))
    const p = spawnSync(process.execPath, [file('../bin/verifyctl.js'), 'verify', '--manifest', file('./fixtures/sepolia/manifest.json'), '--bundle', path, '--offline'], { encoding: 'utf8' })
    expect([p.status, p.stdout, p.stderr]).toEqual([2, '', refusal + '\n'])
  }
  try {
    for (const [record, field] of [['mandate', 'maxFee'], ['alpha', 'fee'], ['beta', 'quotedAt'], ['deliveryAck', WIDE_FIELDS.find(f => f[0] === 'deliveryAck')[1]]])
      refuses(b => { b.records[record].message[field] = Number(b.records[record].message[field]) }, record + '.' + field + ': expected decimal string, not a JSON number')
    refuses(b => { b.openings.result.verdictCode = String(b.openings.result.verdictCode) }, 'verdictCode: expected number, not text')
  } finally {
    rmSync(dir, { recursive: true })
  }
}, 60000)

test('CLI rejects ambiguous modes and missing arguments before reading evidence', async () => {
  const inputs = ['verify', '--manifest', 'm', '--bundle', 'b']
  for (const [args, error] of [
    [[], 'verify requires --manifest and --bundle'],
    [['decode'], 'decode requires one --rpc URL'],
    [['decode', '--rpc', 'http://localhost', '--rpc', 'http://localhost'], 'decode requires one --rpc URL'],
    [['verify', '--manifest', 'm'], 'verify requires --manifest and --bundle'],
    [['verify', '--bundle', 'b'], 'verify requires --manifest and --bundle'],
    [['other', '--manifest', 'm', '--bundle', 'b'], 'verify requires --manifest and --bundle'],
    [inputs, 'Choose --offline, --cache or --rpc'],
    [[...inputs, '--cache', 'c', '--rpc', 'http://localhost'], 'Choose --offline, --cache or --rpc'],
    [[...inputs, '--offline', '--save-cache', 'c'], '--save-cache requires --rpc'],
    [[...inputs, '--rpc', 'http://localhost', '--tx', '0x00'], 'tx: expected bytes32'],
  ])
    await expect(runCli(args)).rejects.toThrow(error)
})

test('the cache binds both logs, amounts, getters, block and transaction references', async () => {
  const wrong = '0x' + 'ee'.repeat(20),
    wrongHash = '0x' + 'ee'.repeat(32)
  const changes = [
    ['receipt.to', null, 'WRONG_VAULT receipt.to'],
    ['receipt.status', '0x0', 'TX_FAILED receipt'],
    ['block.hash', zero, 'TX_FAILED receipt.blockHash'],
    ['block.number', '0x0', 'TX_FAILED receipt.blockHash'],
    ['block.transactions', [], 'TX_FAILED receipt.blockHash'],
    ['mockUSDC', wrong, 'GETTER_MISMATCH decimals'],
    ['orderId', zero, 'NOT_SETTLED settledOrders'],
    ['orderId', zero, 'ANCHOR_HASH_MISMATCH anchoredEvidence'],
  ]
  for (const key of Object.keys(cached.getters)) {
    const code =
      key === 'anchoredEvidence'
        ? 'ANCHOR_HASH_MISMATCH'
        : key === 'settledOrders'
          ? 'NOT_SETTLED'
          : 'GETTER_MISMATCH'
    changes.push(['getters.' + key, null, code + ' ' + key], ['getters.' + key, '0x01', code + ' ' + key])
  }
  const apply = async (edit, failure) => {
    const c = structuredClone(cached)
    edit(c)
    expect(codes((await replay(c)).stage)).toContain(failure)
  }
  for (const [path, value, failure] of changes) {
    await apply((c) => {
      const keys = path.split('.'),
        k = keys.pop()
      keys.reduce((a, b) => a[b], c)[k] = value
    }, failure)
  }
  for (const [address, failure] of [
    [manifest.mockUSDC, 'TRANSFER_MISMATCH mockUSDC.Transfer'],
    [manifest.settlementVault, 'ANCHOR_HASH_MISMATCH OrderSettled'],
  ]) {
    const log = (c) => c.receipt.logs.find((l) => l.address.toLowerCase() === address.toLowerCase())
    for (const [key, value] of [
      ['address', wrong],
      ['removed', true],
      ['transactionHash', zero],
      ['blockHash', zero],
      ['data', '0x'],
    ])
      await apply((c) => {
        log(c)[key] = value
      }, failure)
    for (let i = 0; i < log(cached).topics.length; i++)
      await apply((c) => {
        log(c).topics[i] = wrongHash
      }, failure)
    for (let i = 2; i < log(cached).data.length; i += 64)
      await apply((c) => {
        const l = log(c)
        l.data = l.data.slice(0, i) + '0'.repeat(64) + l.data.slice(i + 64)
      }, failure)
  }
  const o = order(),
    lo = o.r.result.message.completedAt,
    hi = o.r.mandate.message.expiry
  for (const time of [lo - 1n, lo, hi, hi + 1n]) {
    const c = structuredClone(cached)
    c.block.timestamp = toHex(time)
    expect((await replay(c, o)).stage.status).toBe(time < lo || time > hi ? 'FAIL' : 'CACHED')
  }
  for (const input of ['{', null, { ...cached, block: { ...cached.block, timestamp: 1 } }]) {
    expect((await replay(input)).stage).toEqual({
      status: 'UNCONFIRMED',
      failures: [],
      reason: 'Invalid receipt cache',
    })
  }
  expect((await replay(JSON.stringify(cached))).stage).toEqual((await replay(cached)).stage)
})

test('local checks identify every signed link and each pinned participant', async () => {
  const b = bundle()
  for (const [record, fields] of Object.entries({
    alpha: ['mandateHash'],
    beta: ['mandateHash'],
    acceptance: ['mandateHash', 'consideredQuotesRoot'],
    releaseRequest: ['acceptanceHash', 'requestedFieldsCommit'],
    deliveryAck: ['releaseRequestHash', 'deliveryId', 'recordCommitment', 'releasedFieldsCommit'],
    releaseReceipt: [
      'acceptanceHash',
      'releaseRequestHash',
      'deliveryId',
      'deliveryAckHash',
      'releasedFieldsCommit',
    ],
    result: ['releaseReceiptHash'],
  }))
    for (const field of fields) {
      const ctx = order()
      ctx.r[record].message[field] = zero
      const subject = (record === 'releaseReceipt' ? 'receipt' : record) + '.' + field
      expect(codes(links(ctx))).toContain('LINK_MISMATCH ' + subject)
    }
  for (const record of Object.keys(b.records).filter((k) => k !== 'mandate')) {
    const ctx = order()
    ctx.r[record].message.orderId = zero
    expect(codes(links(ctx))).toContain('LINK_MISMATCH ' + record + '.orderId')
  }
  for (const key of ['alpha', 'beta']) {
    const ctx = order()
    ctx.r[key].message.providerSigner = manifest.buyerAgent
    expect(codes(await signatures(ctx))).toContain('UNTRUSTED_AUTHORITY ' + key + '.providerSigner')
    ctx.b.openings[key].requiredNames.push(ctx.b.openings[key].requiredNames[0])
    expect(codes(links(ctx))).toContain('OPENING_MISMATCH ' + key + '.requiredFieldCount')
    ctx.r[key].message.requiredFieldCount = ctx.b.openings[key].requiredNames.length
    expect(codes(links(ctx))).toContain('OPENING_MISMATCH ' + key + '.requiredFieldCount')
  }
  const ctx = order()
  ctx.r.mandate.message.buyerAgent = manifest.releaseAuthority
  expect(codes(await signatures(ctx))).toContain('UNTRUSTED_AUTHORITY mandate.buyerAgent')
  const expected = Object.fromEntries(
    Object.entries({
      maxFee: ctx.r.mandate.message.maxFee,
      alphaFee: ctx.r.alpha.message.fee,
      betaFee: ctx.r.beta.message.fee,
      agreedFee: ctx.r.acceptance.message.agreedFee,
      invoicedFee: ctx.r.result.message.invoicedFee,
    }).map(([k, n]) => [k, { baseUnits: String(n), formatted: formatUnits(n, 6) }]),
  )
  expect(feeReport(ctx)).toEqual(expected)
})

test('time checks report exactly the out-of-order pairs', () => {
  const pairs = [
    ['issuedAt', 'quotedAt'],
    ['quotedAt', 'acceptedAt'],
    ['acceptedAt', 'requestedAt'],
    ['requestedAt', 'authorizedAt'],
    ['authorizedAt', 'ackedAt'],
    ['ackedAt', 'releasedAt'],
    ['releasedAt', 'completedAt'],
    ['acceptedAt', 'quoteExpiry'],
    ['authorizedAt', 'quoteExpiry'],
    ['authorizedAt', 'expiry'],
  ]
  const records = {
    issuedAt: 'mandate',
    expiry: 'mandate',
    quotedAt: 'beta',
    quoteExpiry: 'beta',
    acceptedAt: 'acceptance',
    requestedAt: 'releaseRequest',
    authorizedAt: 'releaseReceipt',
    releasedAt: 'releaseReceipt',
    ackedAt: 'deliveryAck',
    completedAt: 'result',
  }
  for (const winner of ['beta', undefined])
    for (const key of Object.keys(records))
      for (const t of [0n, 2n]) {
        const ctx = order()
        ctx.winner = winner
        for (const [field, record] of Object.entries(records))
          ctx.r[record].message[field] = field === key ? t : 1n
        const time = (k) => ctx.r[records[k]].message[k]
        const expected = pairs
          .filter(
            ([a, b]) => (winner || (records[a] !== 'beta' && records[b] !== 'beta')) && time(a) > time(b),
          )
          .map(([a, b]) => 'TIME_ORDER ' + a + ' <= ' + b)
        expect(codes(links(ctx)).filter((f) => f.startsWith('TIME_ORDER'))).toEqual(expected)
      }
})

test('RPC URL limits and report lines distinguish each verification mode', async () => {
  for (const urls of [[], Array(4).fill('http://localhost')])
    await expect(chainStage(order(), { mode: 'rpc', urls, tx: zero })).rejects.toThrow(
      'Supply one to three RPC URLs',
    )
  expect(() => rpcClient('file:///example')).toThrow('Expected an HTTP RPC URL')
  for (const protocol of ['http', 'https'])
    expect(rpcClient(protocol + '://localhost').transport.url).toBe(protocol + '://localhost')
  const pass = checked([]),
    fail = checked([
      { code: 'WRONG_DOMAIN', subject: 'domain' },
      { code: 'BAD_SIGNATURE', subject: 'beta' },
    ])
  const offline = (await chainStage(order(), { mode: 'offline' })).stage
  expect(offline).toEqual({ status: 'UNCONFIRMED', failures: [], reason: 'offline' })
  expect(statusLines({ stage1: fail, stage2: pass, stage3: offline })).toEqual([
    'Stage 1: FAIL — WRONG_DOMAIN domain, BAD_SIGNATURE beta',
    'Stage 2: PASS',
    'Stage 3: UNCONFIRMED — offline',
  ])
  expect(statusLines({ stage1: pass, stage2: fail, stage3: offline })).toHaveLength(3)
  expect(statusLines({ stage1: pass, stage2: pass, stage3: pass })).toEqual([
    'Stage 1: PASS',
    'Stage 2: PASS',
    'Stage 3: PASS',
  ])
})

test('receipt replay keeps valid settlement events among unrelated logs', async () => {
  const cache = structuredClone(cached)
  const other = { ...cache.receipt.logs[0], topics: [zero], data: '0x' }
  const unrelatedEvents = cache.receipt.logs.map((log) => ({
    ...log,
    topics: [log.topics[0], zero, ...log.topics.slice(2)],
  }))
  cache.receipt.logs = [other, ...cache.receipt.logs, other, ...unrelatedEvents]
  expect((await replay(cache)).stage.status).toBe('CACHED')
})

test('replay keeps bigint timestamps, rejects oversized returns and requires a selected quote', async () => {
  const c = structuredClone(cached)
  c.block.timestamp = BigInt(c.block.timestamp)
  expect((await replay(c)).stage.status).toBe('CACHED')
  for (const suffix of ['00', cached.getters.bankAuthority]) {
    const malformed = structuredClone(cached)
    malformed.getters.bankAuthority += suffix
    expect(codes((await replay(malformed)).stage)).toEqual(['GETTER_MISMATCH bankAuthority'])
  }
  const b = bundle()
  b.records.acceptance.message.selectedQuoteHash = zero
  const report = await verify(manifest, b, {
    mode: 'cache',
    tx: cached.receipt.transactionHash,
    cache: cached,
  })
  expect(report.stage3.status).toBe('FAIL')
  expect(codes(report.stage3)).toContain('ANCHOR_HASH_MISMATCH OrderSettled')
})

test('scalar guards reject boxed hex, fractional small integers and mixed field-name arrays', () => {
  const b = bundle()
  b.records.result.message.orderId = Object(b.records.result.message.orderId)
  expect(() => parseBundle(b)).toThrow('result.orderId: expected bytes32')
  const m = structuredClone(manifest)
  m.settlementVault = Object(m.settlementVault)
  expect(() => parseManifest(m)).toThrow('settlementVault: expected address')
  for (const n of [1.25, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    expect(() => parseManifest({ ...manifest, chainId: n })).toThrow(
      'chainId: expected bigint or decimal string',
    )
  }
  const input = bundle()
  input.openings.alpha.requiredNames = ['vendor_id', 'unknown']
  expect(() => parseBundle(input)).toThrow('openings.alpha: invalid field names')
  input.openings.alpha.requiredNames = []
  expect(parseBundle(input).openings.alpha.requiredNames).toEqual([])
})

test('signature recovery distinguishes the low-s limit and an absent selected signer', async () => {
  const halfOrder = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n
  for (const [s, v, code] of [
    [halfOrder, '1b', 'UNTRUSTED_AUTHORITY'],
    [halfOrder + 1n, '1c', 'BAD_SIGNATURE'],
    [halfOrder, '00', 'BAD_SIGNATURE'],
    [halfOrder, '01', 'BAD_SIGNATURE'],
  ]) {
    const o = order()
    const record = o.r.mandate
    record.signature = record.signature.slice(0, 66) + s.toString(16).padStart(64, '0') + v
    expect(codes(await signatures(o))).toContain(code + ' mandate')
  }
  const b = bundle()
  b.records.acceptance.message.selectedQuoteHash = zero
  const failures = codes(await signatures(orderContext(manifest, b)))
  for (const key of ['deliveryAck', 'result']) expect(failures).toContain('NO_SELECTED_QUOTE ' + key)
})

test('policy openings, verdicts and inclusive fee limits identify each affected record', () => {
  const o = order()
  const { r, b, winner } = o
  b.openings.mandate.allowedNames = []
  expect(codes(links(o))).toContain('OPENING_MISMATCH mandate.allowedFieldsCommit')
  for (const verdict of [0, 1, 2, 3]) {
    b.openings.result.verdictCode = verdict
    expect(codes(links(o)).includes('BAD_VERDICT openings.result.verdictCode')).toBe(
      verdict === 0 || verdict === 3,
    )
  }
  r.mandate.message.maxFee = r[winner].message.fee
  expect(codes(links(o)).filter((f) => f.startsWith('FEE_'))).toEqual([])
  r.mandate.message.maxFee -= 1n
  r.result.message.invoicedFee += 1n
  const failures = codes(links(o))
  for (const key of ['acceptance.agreedFee', 'result.invoicedFee', winner + '.fee'])
    expect(failures).toContain('FEE_ABOVE_CAP ' + key)
  expect(failures).toContain('FEE_MISMATCH result.invoicedFee')
})

test('the settlement ABI describes a nonpayable envelope with no return values', async () => {
  const { settlementAbi } = await import('../dist/src/abi.js')
  expect(settlementAbi[0]).toMatchObject({
    type: 'function',
    name: 'settleOrder',
    stateMutability: 'nonpayable',
    outputs: [],
    inputs: [{ type: 'tuple', name: 'env' }],
  })
})

test('invalid signed records name the signature field for each record', () => {
  for (const key of Object.keys(bundle().records)) {
    const b = bundle()
    b.records[key].signature = null
    expect(() => parseBundle(b)).toThrow(key + '.signature: expected string')
  }
})

test.each([
  ['cache chainId', c => { c.chainId = 2 }, 'WRONG_CHAIN chainId'],
  ['cache settlementVault', c => { c.settlementVault = manifest.buyerAgent }, 'WRONG_VAULT receipt.to'],
  ['receipt transactionHash', c => { c.receipt.transactionHash = zero }, 'TX_FAILED receipt'],
  ...[['transactionHash', zero], ['blockHash', zero], ['removed', true]].map(([field, value]) => [
    'transfer log ' + field,
    c => { c.receipt.logs.find(log => log.address.toLowerCase() === manifest.mockUSDC.toLowerCase())[field] = value },
    'TRANSFER_MISMATCH mockUSDC.Transfer',
  ]),
])('replay rejects a changed %s', async (_label, edit, failure) => {
  const c = structuredClone(cached)
  edit(c)
  const { stage } = await replay(c)
  expect(codes(stage)).toEqual([failure])
  expect(stage.status).toBe('FAIL')
})

// orderContext and chainStage are exported, so each reads its own inputs: orderContext runs the
// manifest and the bundle through their parsers, and chainStage re-reads the order it is given before
// any mode is chosen. Reading parsed values again gives the same order.
test('orderContext and chainStage refuse a manifest or bundle with a malformed address, and accept parsed input unchanged', async () => {
  const flip = a => { const c = getAddress(a), i = [...c].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch))
    return c.slice(0, i) + (c[i] === c[i].toLowerCase() ? c[i].toUpperCase() : c[i].toLowerCase()) + c.slice(i + 1) }
  const good = orderContext(manifest, bundle())
  expect(orderContext(parseManifest(manifest), parseBundle(bundle()))).toEqual(good)
  expect((await chainStage(good, { mode: 'offline' })).stage.status).toBe('UNCONFIRMED')
  const zeroAddress = '0x' + '0'.repeat(40)
  for (const [form, value] of [['bad checksum', flip(manifest.bankAuthority)], ['zero', zeroAddress], ['marker', 'ORDER-MARKER']]) {
    const m = { ...structuredClone(manifest), bankAuthority: value }
    const b = bundle()
    b.domain.verifyingContract = value
    expect(() => orderContext(m, bundle()), 'manifest ' + form).toThrow()
    expect(() => orderContext(manifest, b), 'bundle ' + form).toThrow()
    await expect(chainStage({ ...good, m }, { mode: 'offline' }), 'chainStage manifest ' + form).rejects.toThrow()
    await expect(chainStage({ ...good, b }, { mode: 'offline' }), 'chainStage bundle ' + form).rejects.toThrow()
  }
})
