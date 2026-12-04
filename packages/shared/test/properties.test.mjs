import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import fc from 'fast-check'
import { bytesToHex } from 'viem'
import {
  canonicalSortedUniqueJson, canonicalValue, commitFieldSet, consideredQuotesRoot, deliveryId, evidenceBundleHash,
  fieldLeaf, invoiceFields, outcomeCommit, recordCommitment, recordCommitmentFromLeaves, validateTimestamps,
} from '../src/index.ts'

const { invoice } = JSON.parse(readFileSync(new URL('../fixtures/order-fixture.json', import.meta.url)))
const word = fc.uint8Array({ minLength: 32, maxLength: 32 })
test('field sets are ordered by UTF-8 bytes and contain each name once', () => {
  fc.assert(fc.property(fc.array(fc.string({ unit: 'grapheme' })), names => {
    const expected = [...new Set(names)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    expect(JSON.parse(canonicalSortedUniqueJson(names))).toEqual(expected)
    expect(JSON.parse(canonicalSortedUniqueJson([...names, ...names].reverse()))).toEqual(expected)
  }))
})

test('changing one input byte changes each affected commitment', () => {
  fc.assert(fc.property(word, fc.integer({ min: 0, max: 31 }), fc.integer({ min: 1, max: 255 }),
    (bytes, offset, mask) => {
      const changed = bytes.slice()
      changed[offset] ^= mask
      const a = bytesToHex(bytes), b = bytesToHex(changed)
      function checkWords(fn, count) {
        const args = Array(count).fill(a), original = fn(...args)
        for (let i = 0; i < count; i++) {
          expect(fn(...args.with(i, b))).not.toBe(original)
        }
      }
      checkWords(deliveryId, 2)
      checkWords(evidenceBundleHash, 6)
      checkWords((...quotes) => consideredQuotesRoot(quotes), 2)
      checkWords((id, ...leaves) => recordCommitmentFromLeaves(id, leaves), 10)
      checkWords((id, salt) => outcomeCommit(id, salt, 1), 2)
      expect(outcomeCommit(a, a, 2)).not.toBe(outcomeCommit(a, a, 1))
      expect(commitFieldSet(b, ['vendor_id'])).not.toBe(commitFieldSet(a, ['vendor_id']))
      expect(commitFieldSet(a, ['vendor_id'])).not.toBe(commitFieldSet(a, ['vendor_name']))
      const salts = Object.fromEntries(invoiceFields.map(name => [name, a]))
      const root = recordCommitment(a, invoice, salts)
      expect(recordCommitment(b, invoice, salts)).not.toBe(root)
      for (const [i, field] of invoiceFields.entries()) {
        const text = field === 'line_items' ? 'A' : invoice[field]
        const pos = offset % text.length
        const replacement = text.slice(0, pos) + (text[pos] === 'X' ? 'Z' : 'X') + text.slice(pos + 1)
        const before = field === 'line_items' ? { ...invoice, line_items: [{ item: text }] } : invoice
        const after = { ...before, [field]: field === 'line_items' ? [{ item: replacement }] : replacement }
        const leaf = fieldLeaf(a, i, a, before)
        expect(fieldLeaf(a, i, a, after)).not.toBe(leaf)
        expect(fieldLeaf(a, i, b, before)).not.toBe(leaf)
        expect(fieldLeaf(b, i, a, before)).not.toBe(leaf)
        expect(fieldLeaf(a, (i + 1) % invoiceFields.length, a, before)).not.toBe(leaf)
        expect(recordCommitment(a, after, salts)).not.toBe(recordCommitment(a, before, salts))
        expect(recordCommitment(a, invoice, { ...salts, [field]: b })).not.toBe(root)
      }
    }), { numRuns: 16 })
}, 30000)

test('timestamp validation accepts exactly the ordered tuples', () => {
  const keys = ['issuedAt','quotedAt','acceptedAt','requestedAt','authorizedAt','ackedAt','releasedAt','completedAt']
  const instant = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
  fc.assert(fc.property(fc.array(instant, { minLength: 10, maxLength: 10 }), instants => {
    const ascending = [...instants].sort((a,b) => a < b ? -1 : a > b ? 1 : 0)
    const cases = [instants, ascending, Array(10).fill(instants[0])]
    for (let i = 0; i < 8; i++) cases.push(ascending.with(i, (1n << 64n) - 1n))
    cases.push(ascending.with(8, 0n), ascending.with(9, 0n))
    for (const values of cases) {
      const times = Object.fromEntries([...keys, 'quoteExpiry', 'expiry'].map((k,i) => [k,values[i]]))
      const ordered = values.slice(1,8).every((v,i) => values[i] <= v) &&
        times.authorizedAt <= times.quoteExpiry && times.authorizedAt <= times.expiry
      expect(validateTimestamps(times) === null).toBe(ordered)
    }
  }))
})

test('canonical values preserve nulls and reject malformed text and non-finite numbers', () => {
  expect(canonicalValue({ line_items: [{ value: null }] }, 'line_items')).toBe('[{"value":null}]')
  expect(() => canonicalSortedUniqueJson(['\ud800'])).toThrow('Unpaired surrogate')
  expect(() => canonicalValue({ line_items: [{ value: Infinity }] }, 'line_items')).toThrow('Non-finite number')
})

test('leaf indices and leaf counts report their bounds', () => {
  const id = '0x' + '00'.repeat(32)
  for (const index of [-1, invoiceFields.length]) {
    expect(() => fieldLeaf(id, index, id, invoice)).toThrow('Unknown invoice field index')
  }
  for (const n of [0, 8, 10]) {
    expect(() => recordCommitmentFromLeaves(id, Array(n).fill(id))).toThrow('Expected nine record leaves')
  }
})

test('nested line-item keys follow UTF-16 ordering', () => {
  const keys = { '\uE000': 1, '😀': 2 }
  expect(canonicalValue({ line_items: [{ nested: keys }] }, 'line_items'))
    .toBe('[{"nested":{"😀":2,"\uE000":1}}]')
})
