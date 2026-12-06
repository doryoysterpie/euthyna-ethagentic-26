// The one table of integer bounds for every integer field of a signed record. The services' record
// parser (apps/services/src/records/wire.ts) and the verifier's input parser
// (packages/verifier/src/input.ts) both import it, so the two accept and refuse the same values.
//
// Every uint64 field is a time in Unix seconds. It is signed as a uint64 and stored by the services
// in a SQLite INTEGER (signed 64-bit), so its bound is the overlap of the two, 0 to 2^63 - 1, not
// the full uint64 range.

/** The largest time any signed record carries: 2^63 - 1 seconds. */
export const MAX_SECONDS = (1n << 63n) - 1n

/** The largest value each integer type of a signed record may hold; the smallest is 0. */
export const UINT_MAX = {
  uint8: (1n << 8n) - 1n,
  uint64: MAX_SECONDS,
  uint256: (1n << 256n) - 1n,
} as const

export type BoundedUint = keyof typeof UINT_MAX

/** True when `value` lies in 0..UINT_MAX[type]. */
export function withinUint(type: BoundedUint, value: bigint): boolean {
  return value >= 0n && value <= UINT_MAX[type]
}
