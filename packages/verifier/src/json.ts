import { parse } from 'lossless-json'

function integerToken(token: string): bigint {
  const [mantissa, exponent] = token.split(/[eE]/)
  const [whole, fraction = ''] = mantissa.split('.')
  const coefficient = whole + fraction
  const digits = BigInt(coefficient)
  if (digits === 0n) return 0n
  const power = BigInt(exponent ?? 0n) - BigInt(fraction.length)
  if (power > 77n) throw Error('JSON integer exceeds uint256')
  if (power >= 0n) return digits * 10n ** power
  const trailingZeros = coefficient.length - coefficient.replace(/0+$/, '').length
  if (-power > BigInt(trailingZeros)) throw Error('Expected integer JSON value')
  return digits / 10n ** -power
}

const OWN_MESSAGES = new Set(['JSON integer exceeds uint256', 'Expected integer JSON value'])

// For a bundle: a number that is not an integer, or is too large, becomes NaN, which every field of the
// bundle refuses, so the refusal names the field instead of the JSON text.
function integerOrNaN(token: string): bigint | number {
  try {
    return integerToken(token)
  } catch {
    return NaN
  }
}

// The JSON parser's own messages quote key names and positions from the input, so each is replaced by
// a fixed message naming the kind of fault only.
export function parseIntegerJson(source: string): unknown {
  return read(source, integerToken)
}
/** parseIntegerJson for a bundle's text, whose reader refuses each number by its field. */
export function parseBundleJson(source: string): unknown {
  return read(source, integerOrNaN)
}
function read(source: string, parseNumber: (token: string) => unknown): unknown {
  try {
    return parse(source, null, { parseNumber })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (OWN_MESSAGES.has(message)) throw error
    throw Error(message.startsWith('Duplicate key') ? 'JSON key held twice with different values' : 'Malformed JSON')
  }
}
