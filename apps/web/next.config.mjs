import path from 'node:path'
import { readFileSync } from 'node:fs'

const basePath = '/euthyna-ethagentic-26'
const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
const runAnchor = /^## Run locally$/m.test(readme) ? '#run-locally' : '#running-the-stack'
export default {
  output: 'export',
  basePath,
  trailingSlash: true,
  env: { NEXT_PUBLIC_BASE_PATH: basePath, NEXT_PUBLIC_README_RUN_ANCHOR: runAnchor },
  outputFileTracingRoot: process.cwd(),
  webpack(config, { webpack, isServer }) {
    config.resolve.alias['@euthyna/verifier$'] = path.resolve('.build/verifier/dist/src/index.js')
    if (!isServer) config.plugins.push(new webpack.ProvidePlugin({ Buffer: ['buffer/', 'Buffer'] }))
    config.module.rules.push({ test: /claim-limits\.md$/, type: 'asset/source' })
    return config
  },
}
