import { expect, test } from 'vitest'
import fc from 'fast-check'
import { stringify } from 'lossless-json'
import { parseBundle, parseManifest } from '../dist/src/index.js'
import { types } from '../dist/src/input.js'
import { hashRecord, recordTypes } from '../dist/.build/shared/index.js'
import { bundle, manifest } from './fixture.mjs'

const schemas = [
  { make: bundle, parse: parseBundle },
  { make: () => structuredClone(manifest), parse: parseManifest },
]
function* objects(object, path = []) {
  yield [path, object]
  for (const [key, value] of Object.entries(object)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) yield* objects(value, [...path, key])
  }
}
const at = (input, path) => path.reduce((parent, key) => parent[key], input)
function fieldType(path, value) {
  const key = path.at(-1)
  if (path.length === 4 && path[0] === 'records' && path[2] === 'message')
    return recordTypes[types[path[1]]].find(field => field.name === key).type
  if (key === 'chainId') return 'uint53'
  if (key === 'paymentTokenDecimals' || key === 'verdictCode') return 'uint8'
  if (typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value)) return 'bytes32'
  if (typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value)) return 'address'
}

test('each object rejects an added, removed or renamed key', () => {
  fc.assert(fc.property(fc.string({ maxLength: 12 }), suffix => {
    const added = 'extra_' + suffix
    for (const { make, parse } of schemas) {
      const input = make()
      for (const [, obj] of objects(input)) {
        obj[added] = true
        expect(() => parse(input)).toThrow('unknown key')
        delete obj[added]
        for (const key of Object.keys(obj)) {
          const value = obj[key]
          delete obj[key]
          expect(() => parse(input)).toThrow('missing key')
          obj[added] = value
          expect(() => parse(input)).toThrow('unknown key')
          delete obj[added]
          obj[key] = value
        }
      }
    }
  }), { numRuns: 3 })
})

test('each unsigned field enforces its width and preserves its exact maximum', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 1000 }), n => {
    for (const { make, parse } of schemas) {
      const input = make()
      for (const [path, obj] of objects(input)) {
        for (const [key, original] of Object.entries(obj)) {
          const type = fieldType([...path, key], original)
          if (!type?.startsWith('uint')) continue
          const bits = Number(type.slice(4)), limit = 1n << BigInt(bits)
          for (const invalid of [-BigInt(n), n + 0.25, limit, n + 'x']) {
            obj[key] = invalid
            expect(() => parse(input), [...path, key].join('.')).toThrow()
          }
          for (const max of [limit - 1n, String(limit - 1n)]) {
            obj[key] = max
            const value = at(parse(input), path)[key]
            expect(value).toBe(bits <= 53 ? Number(limit - 1n) : limit - 1n)
          }
          obj[key] = original
        }
      }
    }
  }), { numRuns: 4 })
})

test('each address and bytes32 field enforces length and hexadecimal digits', () => {
  fc.assert(fc.property(fc.nat(), fc.integer({ min: 1, max: 8 }), (index, delta) => {
    for (const { make, parse } of schemas) {
      const input = make()
      for (const [path, obj] of objects(input)) {
        for (const [key, original] of Object.entries(obj)) {
          const type = fieldType([...path, key], original)
          if (type !== 'address' && type !== 'bytes32') continue
          const i = 2 + index % (original.length - 2)
          for (const value of [original.slice(0, -delta), original + '0'.repeat(delta),
            original.slice(0, i) + 'g' + original.slice(i + 1)]) {
            obj[key] = value
            expect(() => parse(input), [...path, key].join('.')).toThrow('expected ' + type)
          }
          obj[key] = original
        }
      }
    }
  }), { numRuns: 4 })
})

test('wire inputs round-trip with all eight digests unchanged', () => {
  fc.assert(fc.property(fc.bigInt({ min: 0n, max: (1n << 256n) - 1n }), fc.string(), (fee, rationale) => {
    const input = bundle()
    input.records.alpha.message.fee = fee
    input.decisionRationale = rationale
    const result = parseBundle(stringify(input))
    expect(result).toEqual(input)
    expect(parseManifest(stringify(manifest))).toEqual(manifest)
    for (const [key, type] of Object.entries(types)) {
      expect(hashRecord(result.domain, type, result.records[key].message))
        .toBe(hashRecord(input.domain, type, input.records[key].message))
    }
  }), { numRuns: 12 })
})
