import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { parseBundle, parseManifest, verify } from '../.build/verifier/dist/src/index.js'
import { hash } from '../.build/verifier/dist/src/input.js'
import { parseIntegerJson } from '../.build/verifier/dist/src/json.js'

const orders = ['order1.json', 'order4.json']
const bundles = [...orders, 'order1-beta-resigned-tamper.json', 'rogue-authority-bundle.json']
const files = [
  'manifest.json',
  ...bundles,
  'settlements.json',
  'rpc.json',
  ...orders.map((n) => 'cache/' + n),
]

function exactKeys(object, keys) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) throw Error('expected object')
  for (const key of keys) if (!Object.hasOwn(object, key)) throw Error('missing key ' + key)
  for (const key of Object.keys(object)) if (!keys.includes(key)) throw Error('unknown key ' + key)
}
async function acquireLock(lock, dest, backup) {
  try {
    await mkdir(lock)
    return
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }

  let active = false
  try {
    const pid = Number(await readFile(join(lock, 'owner'), 'utf8'))
    if (Number.isSafeInteger(pid) && pid > 0) {
      process.kill(pid, 0)
      active = true
    }
  } catch (error) {
    if (error.code === 'EPERM') active = true
    else if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error
  }
  if (!active && !existsSync(dest) && existsSync(backup)) {
    try {
      await rename(backup, dest)
    } catch (error) {
      if (!existsSync(dest)) throw error
    }
  }
  throw Error('Import lock held at public/.evidence-import. Confirm no import is running and ' +
    'public/evidence is restored, then remove public/.evidence-import and retry.')
}

async function install(directory, local) {
  const contents = new Map()
  async function check(name, validate) {
    try {
      const raw = await readFile(join(directory, name), 'utf8')
      contents.set(name, raw)
      return await validate(raw)
    } catch (error) {
      throw Error(name + ': ' + error.message)
    }
  }
  const manifest = await check('manifest.json', (raw) => {
    const value = parseManifest(raw)
    if (!local && value.chainId !== 11155111) throw Error('expected chainId 11155111 or --local')
    return value
  })
  const records = new Map()
  for (const name of bundles) records.set(name, await check(name, parseBundle))
  const tx = await check('settlements.json', (raw) => {
    const values = parseIntegerJson(raw)
    exactKeys(values, orders)
    return Object.fromEntries(orders.map((name) => [name, hash(values[name], name)]))
  })
  await check('rpc.json', (raw) => {
    const urls = parseIntegerJson(raw)
    if (!Array.isArray(urls) || urls.length < 1 || urls.length > 3)
      throw Error('expected one to three HTTPS URLs')
    for (const value of urls) {
      if (typeof value !== 'string' || !URL.canParse(value)) throw Error('expected an HTTPS URL')
      const url = new URL(value)
      if (url.protocol !== 'https:' || url.username || url.password)
        throw Error('expected an HTTPS URL without credentials')
    }
  })
  for (const name of orders)
    await check('cache/' + name, async (raw) => {
      const cache = parseIntegerJson(raw)
      exactKeys(cache, ['chainId', 'settlementVault', 'mockUSDC', 'orderId', 'receipt', 'block', 'getters'])
      exactKeys(cache.getters, [
        'bankAuthority',
        'releaseAuthority',
        'paymentToken',
        'decimals',
        'anchoredEvidence',
        'settledOrders',
      ])
      const report = await verify(manifest, records.get(name), { mode: 'cache', tx: tx[name], cache })
      if (report.stage3.status !== 'CACHED')
        throw Error(
          report.stage3.reason ?? report.stage3.failures.map((f) => f.code + ' ' + f.subject).join(', '),
        )
    })
  const dest = resolve('public/evidence')
  const lock = resolve('public/.evidence-import')
  const stage = join(lock, 'new'),
    backup = join(lock, 'previous')
  await acquireLock(lock, dest, backup)
  let moved = false
  try {
    await writeFile(join(lock, 'owner'), String(process.pid))
    await mkdir(join(stage, 'cache'), { recursive: true })
    for (const name of files) await writeFile(join(stage, name), contents.get(name))
    try {
      await rename(dest, backup)
      moved = true
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    try {
      await rename(stage, dest)
    } catch (error) {
      if (moved) {
        await rename(backup, dest)
        moved = false
      }
      throw error
    }
    if (moved) {
      await rm(backup, { recursive: true })
      moved = false
    }
  } finally {
    if (!moved) await rm(lock, { recursive: true, force: true })
  }
  for (const name of files) console.log(name)
}
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { local: { type: 'boolean' } },
  })
  if (positionals.length !== 1) throw Error('Usage: pnpm evidence:import <dir> [--local]')
  await install(positionals[0], values.local)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
