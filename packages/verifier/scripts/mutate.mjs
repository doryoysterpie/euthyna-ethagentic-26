import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { verify } from '../dist/src/index.js'
import { settleFixture } from '../test/anvil.mjs'
import { manifest, bundle } from '../test/fixture.mjs'

mkdirSync('.local', { recursive: true })
const dir = mkdtempSync(resolve('.local/mutation-chain-'))
const cache = resolve(dir, 'receipt.json')
const chain = await settleFixture()
try {
  const result = await verify(manifest, bundle(), { mode: 'rpc', tx: chain.tx, urls: [chain.url] }, (value) =>
    writeFileSync(cache, JSON.stringify(value)),
  )
  if (result.stage3.status !== 'PASS') throw Error('Could not confirm the mutation fixture on Anvil')
  const child = spawn('pnpm', ['exec', 'stryker', 'run', ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: {
      ...process.env,
      SETTLEMENT_MUTATION_RPC: chain.url,
      SETTLEMENT_MUTATION_TX: chain.tx,
      SETTLEMENT_MUTATION_CACHE: cache,
      SETTLEMENT_SHARED_SRC: resolve('node_modules/@euthyna/shared/src'),
    },
  })
  const [code] = await once(child, 'exit')
  process.exitCode = code ?? 1
} finally {
  await chain.stop()
  rmSync(dir, { recursive: true, force: true })
}
