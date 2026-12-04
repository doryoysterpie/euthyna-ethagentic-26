import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

export default defineConfig({
  resolve: { alias: { '@euthyna/verifier': resolve('node_modules/@euthyna/verifier/src/index.ts') } },
  test: { dir: 'unit' },
})
