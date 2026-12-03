export interface OrderTimestamps {
  issuedAt: bigint
  quotedAt: bigint
  acceptedAt: bigint
  requestedAt: bigint
  authorizedAt: bigint
  ackedAt: bigint
  releasedAt: bigint
  completedAt: bigint
  quoteExpiry: bigint
  expiry: bigint
}

const orderedPairs = [
  ['issuedAt', 'quotedAt'],
  ['quotedAt', 'acceptedAt'],
  ['acceptedAt', 'requestedAt'],
  ['requestedAt', 'authorizedAt'],
  ['authorizedAt', 'ackedAt'],
  ['ackedAt', 'releasedAt'],
  ['releasedAt', 'completedAt'],
  ['acceptedAt', 'quoteExpiry'],
  ['authorizedAt', 'quoteExpiry'],
  ['authorizedAt', 'expiry'],
] as const satisfies readonly (readonly [keyof OrderTimestamps, keyof OrderTimestamps])[]

export function validateTimestamps(times: OrderTimestamps): typeof orderedPairs[number] | null {
  return orderedPairs.find(([left, right]) => times[left] > times[right]) ?? null
}
