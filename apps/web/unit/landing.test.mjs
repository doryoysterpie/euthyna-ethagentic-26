import { execFileSync } from 'node:child_process'
import { expect, test } from 'vitest'

test('the local run link resolves against the base README', () => {
  const base = process.env.GITHUB_BASE_REF || 'main'
  const readme = execFileSync('git', ['show', 'refs/remotes/origin/' + base + ':README.md'], { encoding: 'utf8' })
  expect(readme.split(/\r?\n/).includes('## Run locally'), 'base README is missing the Run locally heading').toBe(true)
})
