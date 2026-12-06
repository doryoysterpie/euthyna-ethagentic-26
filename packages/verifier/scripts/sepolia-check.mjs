import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parseManifest, parseBundle } from '../dist/src/index.js'
import { hash } from '../dist/src/input.js'
import { parseIntegerJson } from '../dist/src/json.js'
import { orderContext } from '../dist/src/local.js'

const cli = fileURLToPath(new URL('../bin/verifyctl.js', import.meta.url))

// Every JSON text is read by the verifier's own reader, parseIntegerJson, which refuses a key held
// twice with different values, a fraction and an integer beyond uint256, and returns each integer as
// a bigint. verifyctl prints every uint64 and uint256 as a decimal string, so an integer in its output
// is a small number (a status code, a uint8): each is returned to a number, and one beyond 2^53 - 1,
// which a number cannot hold exactly, is refused.
function readJson(text) {
  const numbers = (v) => {
    if (typeof v === 'bigint') {
      if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < -BigInt(Number.MAX_SAFE_INTEGER)) throw Error('JSON integer exceeds 2^53 - 1')
      return Number(v)
    }
    if (Array.isArray(v)) return v.map(numbers)
    if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, numbers(x)]))
    return v
  }
  return numbers(parseIntegerJson(text))
}

// A copy of decoded records with each bigint written as its decimal string, as verifyctl prints them.
function decimalStrings(v) {
  if (typeof v === 'bigint') return v.toString()
  if (Array.isArray(v)) return v.map(decimalStrings)
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decimalStrings(x)]))
  return v
}
function verifyctl(args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 120000 })
  if (result.error) throw result.error
  if (result.status !== 0 && result.status !== 1) throw Error(result.stderr.trim() || 'verifyctl failed')
  return { status: result.status, output: readJson(result.stdout), stderr: result.stderr }
}

export function assertDecoded(output, order) {
  const { r, winner } = order
  const expected = {
    mandate: r.mandate,
    winningQuote: r[winner],
    acceptance: r.acceptance,
    releaseReceipt: r.releaseReceipt,
    result: r.result,
  }
  // verifyctl prints uint64 and uint256 as decimal strings.
  const publicRecords = decimalStrings(expected)
  if (!isDeepStrictEqual(output, publicRecords))
    throw Error('decoded output differs from the five signed public records')
}

function decode(tx, urls) {
  const errors = []
  for (const url of urls) {
    try {
      const result = verifyctl(['decode', '--tx', tx, '--rpc', url])
      if (result.status !== 0) throw Error('decode failed')
      return result
    } catch (error) {
      errors.push(error.message)
    }
  }
  throw Error(errors.join('\n'))
}

function check(directory) {
  const read = (name) => readFileSync(join(directory, name), 'utf8')
  const manifest = parseManifest(read('manifest.json'))
  if (manifest.chainId !== 11155111) throw Error('expected Sepolia chain 11155111')
  const urls = readJson(read('rpc.json'))
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > 3)
    throw Error('expected one to three RPC URLs')
  const rpc = urls.flatMap((url) => ['--rpc', url])
  const txs = readJson(read('settlements.json'))
  const cases = [
    { file: 'order1', order: 1, fee: '4' },
    { file: 'order4', order: 4, fee: '3' },
    { file: 'order1-beta-resigned-tamper', order: 1, stage: 'stage3', code: 'ANCHOR_HASH_MISMATCH' },
    { file: 'rogue-authority-bundle', order: 1, stage: 'stage1', code: 'UNTRUSTED_AUTHORITY' },
  ]
  for (const { file, order, fee, stage, code } of cases) {
    const tx = hash(txs['order' + order + '.json'], 'settlement transaction')
    const { output, status } = verifyctl([
      'verify',
      '--manifest',
      join(directory, 'manifest.json'),
      '--bundle',
      join(directory, file + '.json'),
      '--tx',
      tx,
      ...rpc,
    ])
    const stages = [output.stage1.status, output.stage2.status, output.stage3.status].join('/')
    if (code) {
      if (
        status !== 1 ||
        output[stage].status !== 'FAIL' ||
        !output[stage].failures.some((f) => f.code === code) ||
        (stage === 'stage3' && stages !== 'PASS/PASS/FAIL')
      )
        throw Error(file + ': expected ' + code + ', got ' + stages)
      console.log(file + ': ' + stages + ' ' + code)
    } else {
      if (status !== 0 || stages !== 'PASS/PASS/PASS' || output.fees.agreedFee.formatted !== fee)
        throw Error(
          file +
            ': expected PASS/PASS/PASS and fee ' +
            fee +
            ', got ' +
            stages +
            ' and ' +
            output.fees.agreedFee.formatted,
        )
      console.log(file + ': ' + stages + ', fee ' + fee + ' mUSDC, block ' + output.stage3.blockNumber)
    }
  }
  for (const order of ['order1', 'order4']) {
    const bundle = parseBundle(read(order + '.json'))
    const tx = hash(txs[order + '.json'], 'settlement transaction')
    const decoded = decode(tx, urls)
    if (decoded.stderr.trim()) throw Error(order + ' decode: unexpected diagnostic output')
    assertDecoded(decoded.output, orderContext(manifest, bundle))
    console.log(order + ' decode: five signed public records only')
  }
}
if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw Error('Usage: pnpm sepolia:check <evidence-dir>')
    check(process.argv[2])
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
