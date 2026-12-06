import { expect, test } from 'vitest'
import fc from 'fast-check'
import { parseBundle, parseManifest } from '../dist/src/index.js'
import { types } from '../dist/src/input.js'
import { hashRecord, recordTypes, UINT_MAX } from '../dist/.build/shared/index.js'
import { bundle, manifest, wire } from './fixture.mjs'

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
// One more than the largest value a field of `type` may hold: the shared bounds table for a signed
// record's field (a uint64 is a time, 0..2^63 - 1), the full width for any other unsigned field.
const bound = (type, bits) => (type in UINT_MAX ? UINT_MAX[type] : (1n << BigInt(bits)) - 1n) + 1n
// The bundle's number rule: a uint8 is read only as a number, and a signed record's uint64 or uint256
// only as a decimal string in JSON text. The manifest's integers take either form.
const refusesText = (path, type) => type === 'uint8' && ['records', 'openings'].includes(path[0])
const refusesJsonNumber = (path, type) => ['uint64', 'uint256'].includes(type) && path[0] === 'records'
function fieldType(path, value) {
  const key = path.at(-1)
  if (path.length === 4 && path[0] === 'records' && path[2] === 'message')
    return recordTypes[types[path[1]]].find((field) => field.name === key).type
  if (key === 'chainId') return 'uint53'
  if (key === 'paymentTokenDecimals' || key === 'verdictCode') return 'uint8'
  if (typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value)) return 'bytes32'
  if (typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value)) return 'address'
}

test('each object rejects an added, removed or renamed key', () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 12 }), (suffix) => {
      const added = 'extra_' + suffix
      for (const { make, parse } of schemas) {
        const input = make()
        for (const [, obj] of objects(input)) {
          obj[added] = true
          expect(() => parse(input)).toThrow('unknown key')
          expect(() => parse(input)).not.toThrow('extra_')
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
    }),
    { numRuns: 3 },
  )
})

test('each unsigned field enforces its width and preserves its exact maximum', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 1000 }), (n) => {
      for (const { make, parse } of schemas) {
        const input = make()
        for (const [path, obj] of objects(input)) {
          for (const [key, original] of Object.entries(obj)) {
            const type = fieldType([...path, key], original)
            if (!type?.startsWith('uint')) continue
            const bits = Number(type.slice(4)),
              limit = bound(type, bits)
            for (const invalid of [-BigInt(n), n + 0.25, limit, n + 'x']) {
              obj[key] = invalid
              expect(() => parse(input), [...path, key].join('.')).toThrow()
            }
            if (refusesText(path, type)) {
              obj[key] = String(limit - 1n)
              expect(() => parse(input), [...path, key].join('.')).toThrow('expected number, not text')
            }
            for (const max of refusesText(path, type) ? [limit - 1n, Number(limit - 1n)] : [limit - 1n, String(limit - 1n)]) {
              obj[key] = max
              const value = at(parse(input), path)[key]
              expect(value).toBe(bits <= 53 ? Number(limit - 1n) : limit - 1n)
            }
            obj[key] = original
          }
        }
      }
    }),
    { numRuns: 4 },
  )
})

test('each address and bytes32 field enforces length and hexadecimal digits', () => {
  fc.assert(
    fc.property(fc.nat(), fc.integer({ min: 1, max: 8 }), (index, delta) => {
      for (const { make, parse } of schemas) {
        const input = make()
        for (const [path, obj] of objects(input)) {
          for (const [key, original] of Object.entries(obj)) {
            const type = fieldType([...path, key], original)
            if (type !== 'address' && type !== 'bytes32') continue
            const i = 2 + (index % (original.length - 2))
            for (const value of [
              original.slice(0, -delta),
              original + '0'.repeat(delta),
              original.slice(0, i) + 'g' + original.slice(i + 1),
            ]) {
              obj[key] = value
              expect(() => parse(input), [...path, key].join('.')).toThrow('expected ' + type)
            }
            obj[key] = original
          }
        }
      }
    }),
    { numRuns: 4 },
  )
})

test('wire inputs round-trip with all eight digests unchanged', () => {
  fc.assert(
    fc.property(fc.bigInt({ min: 0n, max: (1n << 256n) - 1n }), fc.string(), (fee, rationale) => {
      const input = bundle()
      input.records.alpha.message.fee = fee
      input.decisionRationale = rationale
      const result = parseBundle(wire(input))
      expect(result).toEqual(input)
      expect(parseManifest(wire(manifest))).toEqual(manifest)
      for (const [key, type] of Object.entries(types)) {
        expect(hashRecord(result.domain, type, result.records[key].message)).toBe(
          hashRecord(input.domain, type, input.records[key].message),
        )
      }
    }),
    { numRuns: 12 },
  )
})

test('parser errors name the object, key or scalar that violates the schema', () => {
  const invalid = (parse, obj, pattern) => {
    let error
    try {
      parse(obj)
    } catch (e) {
      error = e.message
    }
    expect(error).toBe(pattern)
  }
  for (const [schema, { make, parse }] of schemas.entries()) {
    const input = make()
    for (const [path, obj] of objects(input)) {
      let label = path.join('.')
      if (!label) label = schema === 0 ? 'bundle' : 'manifest'
      if (schema === 1 && label === 'providers') label = 'manifest.providers'
      if (path[0] === 'records' && path.length > 1) label = path.slice(1).join('.')
      obj.extraKey = true
      invalid(parse, input, label + ': unknown key')
      delete obj.extraKey
      for (const [key, value] of Object.entries(obj)) {
        delete obj[key]
        invalid(parse, input, label + '.' + key + ': missing key')
        obj[key] = value
        const type = fieldType([...path, key], value)
        if (!type || (!type.startsWith('uint') && !['address', 'bytes32'].includes(type))) continue
        let scalar = [...path, key].join('.')
        if (path[0] === 'records') scalar = path[1] + '.' + key
        if (path[0] === 'openings') scalar = ['alpha', 'beta'].includes(path[1]) ? path.join('.') : key
        obj[key] = null
        const integer = refusesText(path, type)
          ? 'integer number'
          : 'bigint or decimal string, or pass the original JSON text'
        invalid(parse, input, scalar + ': expected ' + (type.startsWith('uint') ? integer : type))
        if (type.startsWith('uint')) {
          obj[key] = -1n
          invalid(parse, input, scalar + ': integer out of range')
          for (const digit of [0n, 1n]) {
            obj[key] = String(digit)
            if (refusesText(path, type)) {
              invalid(parse, input, scalar + ': expected number, not text')
              obj[key] = Number(digit)
            }
            expect(BigInt(at(parse(input), path)[key])).toBe(digit)
          }
        } else {
          obj[key] = 'not-hex:' + value
          invalid(parse, input, scalar + ': expected ' + type)
        }
        obj[key] = value
      }
    }
  }
})

test('unsigned tokens reject signs, padding, radix prefixes and fractional wire values', () => {
  const input = bundle(),
    msg = input.records.mandate.message
  for (const value of ['+1', ' 1', '1 ', '0x01', '01', '-0', '1.0', '2e3']) {
    msg.maxFee = value
    expect(() => parseBundle(input)).toThrow('mandate.maxFee: expected bigint or decimal string')
  }
  for (const { make, parse } of schemas) {
    const item = make()
    for (const [path, obj] of objects(item))
      for (const [key, value] of Object.entries(obj)) {
        const type = fieldType([...path, key], value)
        if (!type?.startsWith('uint')) continue
        const bits = Number(type.slice(4)),
          limit = bound(type, bits)
        obj[key] = 'UNSIGNED_TOKEN'
        const source = wire(item),
          max = String(limit - 1n),
          text = refusesJsonNumber(path, type)
        const read = (token) => parse(source.replace('"UNSIGNED_TOKEN"', token))
        for (const token of ['-1', '0.125', String(limit)]) expect(() => read(token)).toThrow()
        if (text) expect(() => read(max)).toThrow('expected decimal string, not a JSON number')
        expect(BigInt(at(read(text ? '"' + max + '"' : max), path)[key])).toBe(limit - 1n)
        obj[key] = value
      }
  }
})
