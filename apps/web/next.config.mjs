import path from 'node:path'

const basePath = '/euthyna-ethagentic-26'
export default {
  output: 'export',
  basePath,
  trailingSlash: true,
  env: { NEXT_PUBLIC_BASE_PATH: basePath },
  outputFileTracingRoot: process.cwd(),
  webpack(config, { webpack, isServer }) {
    config.resolve.alias['@euthyna/verifier$'] = path.resolve('.build/verifier/dist/src/index.js')
    if (!isServer) config.plugins.push(new webpack.ProvidePlugin({ Buffer: ['buffer/', 'Buffer'] }))
    config.module.rules.push({ test: /claim-limits\.md$/, type: 'asset/source' })
    return config
  },
}
