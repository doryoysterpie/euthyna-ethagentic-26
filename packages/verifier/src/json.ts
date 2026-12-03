import { parse } from 'lossless-json'

function integerToken(token: string): bigint {
  if (!/[.eE]/.test(token)) return BigInt(token)
  const [mantissa, exponent = '0'] = token.toLowerCase().split('e')
  const [whole, fraction = ''] = mantissa.split('.')
  const digits = BigInt(whole + fraction)
  if (digits === 0n) return 0n
  const power = BigInt(exponent) - BigInt(fraction.length)
  if (power > 77n) throw Error('JSON integer exceeds uint256')
  if (power >= 0n) return digits * 10n ** power
  if (-power > BigInt(mantissa.length)) throw Error('Expected integer JSON value')
  const divisor = 10n ** -power
  if (digits % divisor !== 0n) throw Error('Expected integer JSON value')
  return digits / divisor
}

export function parseIntegerJson(source: string): unknown {
  return parse(source, null, { parseNumber: integerToken })
}
