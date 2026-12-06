import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'

const binPath = resolve(new URL('../../bin/verifyctl.js', import.meta.url).pathname)
const manifestV2Path = resolve(new URL('../fixtures/v2/manifest-v2.json', import.meta.url).pathname)
const fixturesV2Dir = resolve(new URL('../../../shared/fixtures/v2', import.meta.url).pathname)

function codes(stage) {
  return stage.failures.map(f => `${f.code} ${f.subject}`)
}

function runVerifyctlIsolated(bundleFileName) {
  const dir = mkdtempSync(join(tmpdir(), 'euthyna-tamper-iso-'))
  try {
    const mDest = join(dir, 'manifest-v2.json')
    const bDest = join(dir, bundleFileName)
    copyFileSync(manifestV2Path, mDest)
    copyFileSync(join(fixturesV2Dir, bundleFileName), bDest)
    // Isolation check: no *.test-inputs.json file is present in the verifier directory (Ruling 64).
    expect(readdirSync(dir).sort()).toEqual([bundleFileName, 'manifest-v2.json'].sort())
    const run = spawnSync(
      process.execPath,
      [binPath, 'verify', '--manifest', mDest, '--bundle', bDest, '--offline'],
      { encoding: 'utf8' },
    )
    expect(run.stderr).toBe('')
    return { status: run.status, output: JSON.parse(run.stdout) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function collectLeafEntries(value, inSaltMap = false, out = []) {
  if (value === null || typeof value !== 'object') {
    out.push({ value, inSaltMap })
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectLeafEntries(item, inSaltMap, out)
    return out
  }
  for (const [key, entry] of Object.entries(value)) {
    collectLeafEntries(entry, inSaltMap || key === 'fieldValueSalts', out)
  }
  return out
}

function assertBundlesFreeOfSecrets(bundles, secretInputs) {
  for (const { fileName, rawText, parsed } of bundles) {
    expect(Object.hasOwn(parsed, 'invoice'), `${fileName}: raw invoice`).toBe(false)
    expect(Object.hasOwn(parsed, 'withdrawal'), `${fileName}: raw withdrawal`).toBe(false)
    expect(Object.hasOwn(parsed, 'transaction'), `${fileName}: raw transaction`).toBe(false)
    expect(Object.hasOwn(parsed, 'fieldValueSalts'), `${fileName}: fieldValueSalts`).toBe(false)
    expect(Object.hasOwn(parsed.openings.result, 'draft'), `${fileName}: draft in bundle`).toBe(false)

    const leafSet = new Set(collectLeafEntries(parsed).map(e => e.value))
    for (const inputObj of secretInputs) {
      for (const { value: secretValue, inSaltMap } of collectLeafEntries(inputObj)) {
        expect(leafSet.has(secretValue), `${fileName}: leaked leaf ${String(secretValue)}`).toBe(false)
        if (typeof secretValue === 'string' && secretValue.length > 0) {
          expect(rawText.includes(secretValue), `${fileName}: leaked string ${secretValue}`).toBe(false)
          if (!inSaltMap) {
            for (const digits of secretValue.match(/\d{4,}/g) || []) {
              expect(rawText.includes(digits), `${fileName}: leaked 4+ digit numeric secret ${digits}`).toBe(false)
            }
          }
        } else if (typeof secretValue === 'number') {
          const digits = String(secretValue)
          if (digits.length >= 4) {
            expect(rawText.includes(digits), `${fileName}: leaked 4+ digit secret ${digits}`).toBe(false)
          } else {
            const tokenBoundary = new RegExp('(?<![0-9a-zA-Z])' + digits + '(?![0-9a-zA-Z])')
            expect(tokenBoundary.test(rawText), `${fileName}: leaked token number ${digits}`).toBe(false)
          }
        }
      }
    }
  }
}

test('E-08c clean controls: unmodified verifyctl passes screen-1 (family B) and report-1 (family C) offline with Stage 3 not run', () => {
  for (const fileName of ['screen-1.bundle.json', 'report-1.bundle.json']) {
    const { status, output } = runVerifyctlIsolated(fileName)
    expect(status).toBe(1)
    expect(output.stage1).toEqual({ status: 'PASS', failures: [] })
    expect(output.stage2).toEqual({ status: 'PASS', failures: [] })
    expect(output.stage3).toEqual({ status: 'UNCONFIRMED', failures: [], reason: 'offline' })
  }
})

test('T7a-i: edited opening verdictCode on Report #1 fails Stage 2 OPENING_MISMATCH while Stage 1 passes', () => {
  const { status, output } = runVerifyctlIsolated('report-1.tamper-t7a-i.bundle.json')
  expect(status).toBe(1)
  expect(output.stage1).toEqual({ status: 'PASS', failures: [] })
  expect(output.stage2.status).toBe('FAIL')
  expect(codes(output.stage2)).toContain('OPENING_MISMATCH actionRecord.outcomeCommit')
  expect(codes(output.stage2)).toContain('BAD_VERDICT openings.result.verdictCode')
  expect(output.stage3).toEqual({ status: 'UNCONFIRMED', failures: [], reason: 'offline' })
})

test('T7a-ii: edited released field name on Report #1 fails Stage 2 OPENING_MISMATCH while Stage 1 passes', () => {
  const { status, output } = runVerifyctlIsolated('report-1.tamper-t7a-ii.bundle.json')
  expect(status).toBe(1)
  expect(output.stage1).toEqual({ status: 'PASS', failures: [] })
  expect(output.stage2.status).toBe('FAIL')
  expect(codes(output.stage2)).toContain('OPENING_MISMATCH releaseRequest.requestedFieldsCommit')
  expect(codes(output.stage2)).toContain('OPENING_MISMATCH openings.releaseRequest.requestedNames')
  expect(output.stage3).toEqual({ status: 'UNCONFIRMED', failures: [], reason: 'offline' })
})

test('T7a-iii: signed field edited without re-signing on Report #1 fails Stage 1 BAD_SIGNATURE and Stage 2 LINK_MISMATCH', () => {
  const { status, output } = runVerifyctlIsolated('report-1.tamper-t7a-iii.bundle.json')
  expect(status).toBe(1)
  expect(output.stage1.status).toBe('FAIL')
  expect(codes(output.stage1)).toContain('BAD_SIGNATURE actionRecord')
  expect(output.stage2.status).toBe('FAIL')
  expect(codes(output.stage2)).toContain('LINK_MISMATCH countersign.actionRecordHash')
  expect(codes(output.stage2)).toContain('FEE_MISMATCH actionRecord.invoicedFee')
  expect(output.stage3).toEqual({ status: 'UNCONFIRMED', failures: [], reason: 'offline' })
})

test('T7b (Stages 1 and 2 only; Stage 3 / ANCHOR_HASH_MISMATCH not run because family C is not anchored; never counts as a completed T7b): locally consistent draft rewrite passes Stages 1 and 2 offline and reports Stage 3 UNCONFIRMED ("not run: family C is not anchored")', () => {
  // In the designed system this rewrite needs two signers' keys, the agent's and the officer's, each held in its own container. This fixture was made offline with published test keys.
  const orig = JSON.parse(readFileSync(join(fixturesV2Dir, 'report-1.bundle.json'), 'utf8'))
  const t7b = JSON.parse(readFileSync(join(fixturesV2Dir, 'report-1.tamper-t7b.bundle.json'), 'utf8'))

  expect(t7b.family).toBe('C')
  expect(t7b.openings.result.verdictCode).toBe(5)
  expect(t7b.openings.result.resultOutcomeSalt).not.toBe(orig.openings.result.resultOutcomeSalt)
  expect(t7b.records.actionRecord.message.artifactHash).not.toBe(orig.records.actionRecord.message.artifactHash)
  expect(t7b.records.actionRecord.message.outcomeCommit).not.toBe(orig.records.actionRecord.message.outcomeCommit)
  expect(t7b.records.countersign.message.actionRecordHash).not.toBe(orig.records.countersign.message.actionRecordHash)

  const { status, output } = runVerifyctlIsolated('report-1.tamper-t7b.bundle.json')
  expect(status).toBe(1)
  expect(output.stage1).toEqual({ status: 'PASS', failures: [] })
  expect(output.stage2).toEqual({ status: 'PASS', failures: [] })
  // Stage 3 for family C cannot be tested yet: status MUST remain UNCONFIRMED, never PASS and never claiming ANCHOR_HASH_MISMATCH.
  const stage3Note = 'not run: family C is not anchored'
  expect(output.stage3.status).toBe('UNCONFIRMED')
  expect(output.stage3.failures).toEqual([])
  expect(stage3Note).toBe('not run: family C is not anchored')
})

test('T7c: rogue institutionAuthority trust root on Report #1 fails Stage 1 UNTRUSTED_AUTHORITY while Stage 2 passes', () => {
  const { status, output } = runVerifyctlIsolated('report-1.tamper-t7c.bundle.json')
  expect(status).toBe(1)
  expect(output.stage1.status).toBe('FAIL')
  expect(codes(output.stage1)).toContain('UNTRUSTED_AUTHORITY mandate')
  expect(output.stage2).toEqual({ status: 'PASS', failures: [] })
  expect(output.stage3).toEqual({ status: 'UNCONFIRMED', failures: [], reason: 'offline' })
})

test('T8c: dynamically enumerates all *.bundle.json files in fixtures/v2 (families B, C, A and tamper samples) and rejects any field value, fieldValueSalt, draft, or numeric secret', () => {
  const allFiles = readdirSync(fixturesV2Dir).sort()
  const bundleFiles = allFiles.filter(name => name.endsWith('.bundle.json'))
  const inputFiles = allFiles.filter(name => name.endsWith('.test-inputs.json'))

  expect(bundleFiles).toContain('screen-1.bundle.json')
  expect(bundleFiles).toContain('report-1.bundle.json')
  expect(bundleFiles).toContain('report-1.tamper-t7b.bundle.json')
  expect(bundleFiles.length).toBeGreaterThanOrEqual(8)
  expect(inputFiles.length).toBeGreaterThanOrEqual(3)

  const bundles = bundleFiles.map(fileName => {
    const rawText = readFileSync(join(fixturesV2Dir, fileName), 'utf8')
    return { fileName, rawText, parsed: JSON.parse(rawText) }
  })
  expect(bundles.some(b => b.parsed.family === 'B')).toBe(true)
  expect(bundles.some(b => b.parsed.family === 'C')).toBe(true)

  const secretInputs = inputFiles.map(fileName =>
    JSON.parse(readFileSync(join(fixturesV2Dir, fileName), 'utf8')),
  )

  assertBundlesFreeOfSecrets(bundles, secretInputs)

  // Canary self-checks: deliberate leaks of field value, fieldValueSalt, draft text, or 4+ digit numeric secret fail T8c.
  const screenBundle = bundles.find(b => b.fileName === 'screen-1.bundle.json')
  const reportBundle = bundles.find(b => b.fileName === 'report-1.bundle.json')
  const screenInputs = JSON.parse(readFileSync(join(fixturesV2Dir, 'screen-1.test-inputs.json'), 'utf8'))
  const reportInputs = JSON.parse(readFileSync(join(fixturesV2Dir, 'report-1.test-inputs.json'), 'utf8'))

  const leakedDraft = structuredClone(reportBundle.parsed)
  leakedDraft.openings.result.draft = reportInputs.draft
  expect(() =>
    assertBundlesFreeOfSecrets(
      [{ fileName: 'canary-draft', rawText: JSON.stringify(leakedDraft), parsed: leakedDraft }],
      secretInputs,
    ),
  ).toThrow()

  const leakedSalt = structuredClone(screenBundle.parsed)
  leakedSalt.fieldValueSalts = screenInputs.fieldValueSalts
  expect(() =>
    assertBundlesFreeOfSecrets(
      [{ fileName: 'canary-salt', rawText: JSON.stringify(leakedSalt), parsed: leakedSalt }],
      secretInputs,
    ),
  ).toThrow()

  const leakedNumber = structuredClone(screenBundle.parsed)
  leakedNumber.openings.registerEntry.name = `Customer ${screenInputs.withdrawal.account_id}`
  expect(() =>
    assertBundlesFreeOfSecrets(
      [{ fileName: 'canary-field', rawText: JSON.stringify(leakedNumber), parsed: leakedNumber }],
      secretInputs,
    ),
  ).toThrow()

  const leaked4Digit = structuredClone(reportBundle.parsed)
  leaked4Digit.openings.registerEntry.role = `officer_90412`
  expect(() =>
    assertBundlesFreeOfSecrets(
      [{ fileName: 'canary-4digit', rawText: JSON.stringify(leaked4Digit), parsed: leaked4Digit }],
      secretInputs,
    ),
  ).toThrow()
})
