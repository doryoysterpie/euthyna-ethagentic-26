import { getAddress, isAddress, type Address } from 'viem'

/**
 * The one address reader for every address a deployment, a manifest or the pinned addresses file
 * holds: 0x and 40 hex digits, either all one case or carrying a valid EIP-55 checksum, and not the
 * zero address. It returns the checksummed form. Anything else throws an Error with `message`, which
 * the caller fixes so that the input is never quoted.
 */
export function strictAddress(value: unknown, message: string): Address {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error(message)
  const digits = value.slice(2)
  const singleCase = digits === digits.toLowerCase() || digits === digits.toUpperCase()
  if (!singleCase && !isAddress(value, { strict: true })) throw new Error(message)
  if (/^0+$/.test(digits)) throw new Error(message)
  return getAddress(`0x${digits.toLowerCase()}`)
}

/** True when strictAddress accepts both values and they name the same address; false otherwise. */
export function sameAddress(a: unknown, b: unknown): boolean {
  try {
    return strictAddress(a, 'address') === strictAddress(b, 'address')
  } catch {
    return false
  }
}
