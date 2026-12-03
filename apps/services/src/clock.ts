// Every service reads time through this one interface, in Unix seconds as bigint (uint64 on chain).
// A test offset can be set only through TEST_CLOCK_OFFSET_SECONDS. The demo compose file never sets it.

export interface Clock {
  nowSeconds(): bigint;
}

export const TEST_CLOCK_VARIABLE = 'TEST_CLOCK_OFFSET_SECONDS';

export function systemClock(offsetSeconds = 0n): Clock {
  return { nowSeconds: () => BigInt(Math.floor(Date.now() / 1000)) + offsetSeconds };
}

/** Builds the service clock from the environment. An unset variable means no offset. */
export function clockFromEnv(env: NodeJS.ProcessEnv = process.env): Clock {
  const raw = env[TEST_CLOCK_VARIABLE];
  if (raw === undefined) return systemClock();
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`${TEST_CLOCK_VARIABLE} must be an integer number of seconds; got ${JSON.stringify(raw)}`);
  }
  return systemClock(BigInt(raw));
}

/** A clock fixed at `start`, moved only by `advance`. For tests. */
export function manualClock(start: bigint): Clock & { advance(seconds: bigint): void } {
  let now = start;
  return {
    nowSeconds: () => now,
    advance: (seconds) => {
      now += seconds;
    },
  };
}
