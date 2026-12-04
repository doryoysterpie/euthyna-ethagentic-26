import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { decodeSettlement, verify, statusLines, type ChainInput } from './index.js'
import { requireHttpRpcUrl } from './chain.js'
import { hash } from './input.js'

const read = (path: string) => readFileSync(path, 'utf8')
const print = (value: unknown) => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2)
async function main() {
  const [command, ...args] = process.argv.slice(2)
  const { values: v } = parseArgs({ args, options: {
    manifest: { type: 'string' }, bundle: { type: 'string' }, tx: { type: 'string' },
    rpc: { type: 'string', multiple: true }, offline: { type: 'boolean' },
    cache: { type: 'string' }, 'save-cache': { type: 'string' },
  } })
  v.rpc?.forEach(requireHttpRpcUrl)
  if (command === 'decode') {
    if (v.rpc?.length !== 1) throw Error('decode requires one --rpc URL')
    console.log(print(await decodeSettlement(hash(v.tx,'tx'), v.rpc[0])))
    return
  }
  if (command !== 'verify' || !v.manifest || !v.bundle) throw Error('verify requires --manifest and --bundle')
  if (Number(!!v.offline) + Number(!!v.cache) + Number(!!v.rpc) !== 1) throw Error('Choose --offline, --cache or --rpc')
  if (v['save-cache'] && !v.rpc) throw Error('--save-cache requires --rpc')
  const chain: ChainInput = v.offline ? { mode: 'offline' } : v.cache ?
    { mode: 'cache', tx: hash(v.tx,'tx'), cache: read(v.cache) } :
    { mode: 'rpc', tx: hash(v.tx,'tx'), urls: v.rpc! }
  const cachePath = v['save-cache']
  let cacheWritten = false
  const report = await verify(read(v.manifest), read(v.bundle), chain,
    cache => {
      if (cachePath) {
        writeFileSync(cachePath, print(cache) + '\n')
        cacheWritten = true
      }
    })
  if (cachePath && !cacheWritten) console.error('No receipt cache was written.')
  console.log(print({ ...report, statusLines: statusLines(report) }))
  process.exitCode = [report.stage1, report.stage2, report.stage3].every(s => s.status === 'PASS') ? 0 : 1
}
main().catch(error => { console.error(error.message); process.exitCode = 2 })
