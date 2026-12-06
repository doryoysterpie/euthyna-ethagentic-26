import { execFileSync } from 'node:child_process'
import { expect, test } from 'vitest'
import config from '../next.config.mjs'

test('the landing link selects a local run section in the current main README', () => {
  const readme = execFileSync('git', ['show', 'refs/remotes/origin/main:README.md'], { encoding: 'utf8' })
  const expected = /^## Run locally$/m.test(readme) ? '## Run locally' : '### Running the stack'
  expect(readme.split(/\r?\n/)).toContain(expected)
  expect(config.env.NEXT_PUBLIC_README_RUN_ANCHOR).toBe('#' + expected.replace(/^#+ /, '').toLowerCase().replaceAll(' ', '-'))
})
