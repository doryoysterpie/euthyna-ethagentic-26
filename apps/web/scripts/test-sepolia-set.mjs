import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const directory = await mkdtemp(join(tmpdir(), 'auditor-sepolia-'))
const input = join(directory, 'input')
const env = {
  ...process.env,
  AUDITOR_TEST_SEPOLIA_DIR: input,
  AUDITOR_TEST_EVIDENCE_DIR: join(directory, 'public/evidence'),
}
try {
  execFileSync('pnpm', ['run', 'evidence'], { env, stdio: 'inherit' })
  await mkdir(join(directory, 'public'))
  execFileSync(process.execPath, [resolve('scripts/import-evidence.mjs'), input], {
    cwd: directory, stdio: 'inherit',
  })
  execFileSync('pnpm', ['run', 'test', '--grep', '@imported-evidence'], { env, stdio: 'inherit' })
} finally {
  await rm(directory, { recursive: true, force: true })
}
