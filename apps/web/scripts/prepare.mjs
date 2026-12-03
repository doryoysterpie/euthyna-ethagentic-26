import { cpSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const output = '.build/verifier'
mkdirSync(output, { recursive: true })
for (const name of ['src', 'bin', 'package.json', 'tsconfig.json']) {
  cpSync('node_modules/@euthyna/verifier/' + name, output + '/' + name, { recursive: true })
}
cpSync('node_modules/@euthyna/shared/src', output + '/.build/shared', { recursive: true })
execFileSync('pnpm', ['exec', 'tsc', '-p', output], { stdio: 'inherit' })
