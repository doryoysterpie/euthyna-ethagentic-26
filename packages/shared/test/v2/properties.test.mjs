import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import fc from 'fast-check'
import { bytesToHex } from 'viem'
import {
  canonicalSortedUniqueJson,
  commitFieldSet,
  consideredQuotesRoot,
  decimalAmountFields,
  deliveryId,
  evidenceBundleHash,
  fieldLeaf,
  invoiceFields,
  outcomeCommit,
  recordCommitment,
  recordCommitmentFromLeaves,
  registerEntryHash,
  transactionFields,
  validateTimestamps,
  withdrawalFields,
} from '../../src/v2/index.ts'

const readJson = relPath => JSON.parse(readFileSync(new URL(relPath, import.meta.url), 'utf8'))
const order1Inputs = readJson('../../fixtures/v2/order-1.test-inputs.json')
const screen1Inputs = readJson('../../fixtures/v2/screen-1.test-inputs.json')
const report1Inputs = readJson('../../fixtures/v2/report-1.test-inputs.json')

const word = fc.uint8Array({ minLength: 32, maxLength: 32 })

test('field sets are ordered by UTF-8 bytes and deduplicated', () => {
  fc.assert(
    fc.property(fc.array(fc.string({ unit: 'grapheme' })), names => {
      const expected = [...new Set(names)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      expect(JSON.parse(canonicalSortedUniqueJson(names))).toEqual(expected)
      expect(JSON.parse(canonicalSortedUniqueJson([...names, ...names].reverse()))).toEqual(expected)
    }),
  )
})

test('changing one input byte changes each affected v2 commitment across all three schemas', () => {
  fc.assert(
    fc.property(word, fc.integer({ min: 0, max: 31 }), fc.integer({ min: 1, max: 255 }), (bytes, offset, mask) => {
      const changed = bytes.slice()
      changed[offset] ^= mask
      const a = bytesToHex(bytes)
      const b = bytesToHex(changed)

      function checkWords(fn, count) {
        const args = Array(count).fill(a)
        const original = fn(...args)
        for (let i = 0; i < count; i++) {
          expect(fn(...args.with(i, b))).not.toBe(original)
        }
      }

      checkWords(deliveryId, 2)
      checkWords(evidenceBundleHash, 7)
      checkWords((...quotes) => consideredQuotesRoot(quotes), 2)
      checkWords((id, salt) => outcomeCommit(id, salt, 3), 2)
      expect(outcomeCommit(a, a, 5)).not.toBe(outcomeCommit(a, a, 3))
      expect(commitFieldSet(b, ['vendor_id'])).not.toBe(commitFieldSet(a, ['vendor_id']))
      expect(commitFieldSet(a, ['vendor_id'])).not.toBe(commitFieldSet(a, ['vendor_name']))
      expect(registerEntryHash('A', 'officer', 'active', 1800000000n)).not.toBe(
        registerEntryHash('B', 'officer', 'active', 1800000000n),
      )

      const schemaCases = [
        ['invoice', order1Inputs.invoice, invoiceFields],
        ['withdrawal', screen1Inputs.withdrawal, withdrawalFields],
        ['transaction', report1Inputs.transaction, transactionFields],
      ]
      for (const [schema, record, fields] of schemaCases) {
        const salts = Object.fromEntries(fields.map(name => [name, a]))
        const root = recordCommitment(schema, a, record, salts)
        expect(recordCommitment(schema, b, record, salts)).not.toBe(root)
        checkWords((id, ...leaves) => recordCommitmentFromLeaves(schema, id, leaves), fields.length + 1)

        for (const [i, field] of fields.entries()) {
          const text = field === 'line_items' ? 'A' : record[field]
          const pos = offset % text.length
          const isDecimal = decimalAmountFields[schema].has(field)
          const replacement = isDecimal
            ? text.slice(0, -1) + (text.at(-1) === '0' ? '1' : '0')
            : text.slice(0, pos) + (text[pos] === 'X' ? 'Z' : 'X') + text.slice(pos + 1)
          const before = field === 'line_items' ? { ...record, line_items: [{ item: text }] } : record
          const after = { ...before, [field]: field === 'line_items' ? [{ item: replacement }] : replacement }
          const leaf = fieldLeaf(schema, a, i, a, before)
          expect(fieldLeaf(schema, a, i, a, after)).not.toBe(leaf)
          expect(fieldLeaf(schema, a, i, b, before)).not.toBe(leaf)
          expect(fieldLeaf(schema, b, i, a, before)).not.toBe(leaf)
          expect(fieldLeaf(schema, a, (i + 1) % fields.length, a, before)).not.toBe(leaf)
          expect(recordCommitment(schema, a, after, salts)).not.toBe(recordCommitment(schema, a, before, salts))
          expect(recordCommitment(schema, a, record, { ...salts, [field]: b })).not.toBe(root)
        }
      }
    }),
    { numRuns: 8 },
  )
}, 30000)

test('timestamp validation accepts exactly the ordered v2 tuples with strict approval bounds', () => {
  const keys = [
    'issuedAt',
    'quotedAt',
    'acceptedAt',
    'requestedAt',
    'approvedAt',
    'authorizedAt',
    'ackedAt',
    'releasedAt',
    'completedAt',
    'signedAt',
  ]
  const instant = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
  fc.assert(
    fc.property(fc.array(instant, { minLength: 12, maxLength: 12 }), instants => {
      const ascending = [...instants].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      const cases = [instants, ascending, Array(12).fill(instants[0])]
      for (let i = 0; i < 10; i++) cases.push(ascending.with(i, (1n << 64n) - 1n))
      cases.push(ascending.with(10, 0n), ascending.with(11, 0n))
      for (const values of cases) {
        const times = Object.fromEntries([...keys, 'quoteExpiry', 'expiry'].map((k, i) => [k, values[i]]))
        const ordered =
          times.issuedAt <= times.quotedAt &&
          times.quotedAt <= times.acceptedAt &&
          times.acceptedAt <= times.requestedAt &&
          times.requestedAt < times.approvedAt &&
          times.approvedAt < times.authorizedAt &&
          times.authorizedAt <= times.ackedAt &&
          times.ackedAt <= times.releasedAt &&
          times.releasedAt <= times.completedAt &&
          times.completedAt <= times.signedAt &&
          times.acceptedAt <= times.quoteExpiry &&
          times.authorizedAt <= times.quoteExpiry &&
          times.authorizedAt <= times.expiry
        expect(validateTimestamps(times) === null).toBe(ordered)
      }
    }),
  )
})

test('leaf indices and counts enforce each schema length', () => {
  const id = '0x' + '00'.repeat(32)
  for (const [schema, record, fields] of [
    ['invoice', order1Inputs.invoice, invoiceFields],
    ['withdrawal', screen1Inputs.withdrawal, withdrawalFields],
    ['transaction', report1Inputs.transaction, transactionFields],
  ]) {
    for (const index of [-1, fields.length]) {
      expect(() => fieldLeaf(schema, id, index, id, record)).toThrow(`Unknown ${schema} field index`)
    }
    for (const n of [0, fields.length - 1, fields.length + 1]) {
      expect(() => recordCommitmentFromLeaves(schema, id, Array(n).fill(id))).toThrow(
        `Expected ${fields.length} record leaves for ${schema}`,
      )
    }
  }
})
