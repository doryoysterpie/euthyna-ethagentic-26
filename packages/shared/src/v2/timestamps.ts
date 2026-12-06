export interface TaskTimestamps {
  issuedAt: bigint
  quotedAt?: bigint | undefined
  acceptedAt?: bigint | undefined
  requestedAt: bigint
  approvedAt?: bigint | undefined
  authorizedAt: bigint
  ackedAt: bigint
  releasedAt: bigint
  completedAt: bigint
  signedAt?: bigint | undefined
  quoteExpiry?: bigint | undefined
  expiry: bigint
}

export type TimestampKey = keyof TaskTimestamps
export type TimestampPair = readonly [TimestampKey, TimestampKey]

function pair(left: TimestampKey, right: TimestampKey): TimestampPair {
  return [left, right]
}

const strictPairs = new Set<string>(['requestedAt:approvedAt', 'approvedAt:authorizedAt'])

export function requiredTimestampPairs(times: TaskTimestamps): TimestampPair[] {
  const pairs: TimestampPair[] = []

  if (times.quotedAt !== undefined && times.acceptedAt !== undefined) {
    pairs.push(pair('issuedAt', 'quotedAt'), pair('quotedAt', 'acceptedAt'), pair('acceptedAt', 'requestedAt'))
  } else if (times.quotedAt !== undefined) {
    pairs.push(pair('issuedAt', 'quotedAt'), pair('quotedAt', 'requestedAt'))
  } else if (times.acceptedAt !== undefined) {
    pairs.push(pair('issuedAt', 'acceptedAt'), pair('acceptedAt', 'requestedAt'))
  } else {
    pairs.push(pair('issuedAt', 'requestedAt'))
  }

  if (times.approvedAt !== undefined) {
    pairs.push(pair('requestedAt', 'approvedAt'), pair('approvedAt', 'authorizedAt'))
  }
  pairs.push(
    pair('requestedAt', 'authorizedAt'),
    pair('authorizedAt', 'ackedAt'),
    pair('ackedAt', 'releasedAt'),
    pair('releasedAt', 'completedAt'),
  )

  if (times.signedAt !== undefined) {
    pairs.push(pair('completedAt', 'signedAt'))
  }

  if (times.quoteExpiry !== undefined) {
    if (times.acceptedAt !== undefined) pairs.push(pair('acceptedAt', 'quoteExpiry'))
    pairs.push(pair('authorizedAt', 'quoteExpiry'))
  }

  pairs.push(pair('authorizedAt', 'expiry'))
  return pairs
}

export function validateTimestamps(times: TaskTimestamps): TimestampPair | null {
  for (const [left, right] of requiredTimestampPairs(times)) {
    const leftValue = times[left]
    const rightValue = times[right]
    if (leftValue !== undefined && rightValue !== undefined) {
      const broken = strictPairs.has(`${left}:${right}`) ? leftValue >= rightValue : leftValue > rightValue
      if (broken) return [left, right]
    }
  }
  return null
}
