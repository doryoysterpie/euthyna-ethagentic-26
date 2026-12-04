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

export function parseIntegerJson(source: string): unknown {
  return parse(source, null, { parseNumber: integerToken })
}
